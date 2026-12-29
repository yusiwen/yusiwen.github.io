---
layout: post_page
title: '大模型笔记2#'
categories: ['技术', 'AI']
---

### 一个 int8 矩阵乘要读多少字节

> the whole gap in one line: **bytes per output tile**.
>
> 一次 Q8_0 预填充对比记录的结论

预填充的时间大头是每层那七个投影矩阵乘。两份实现跑同一个 int8 矩阵乘，能差出四倍：乘加次数一模一样，差的是一个 tile 每产出一个输出元素要读多少字节。这篇把块形状、sector、bank、常驻块数这几件事说清楚，再说说它们算不到的地方。

<!-- break -->

### 时间的大头在哪儿

一层 Transformer 里，attention 的四个投影约 4d² 个权重，FFN 两个矩阵 8d²，四倍扩张是 Vaswani 2017 定下的[^1]；拿 Qwen3-0.6B 举例，d 是 1024，28 层，一层七个矩阵乘，一次 2048 token 的预填充就是 196 次内核发射。

预填充和解码的差别在 M：解码一次只有一个 token，预填充一次有 2048 个，同一份权重读一遍摊给所有 token。所以预填充要按 tile 来算。

Q8_0 的块形状很朴素：32 个 int8 加一个 f16 的 scale，34 字节[^2]。激活也按 32 个一组量化，多带一个 f16 的和，36 字节（llama.cpp 的 `block_q8_1`），或者为了对齐补到 40 字节。

### 每输出元素的字节数

取一个 tile：`M_t` 个 token 乘 `N_t` 个输出行，K 是收缩维度，Q8_0 每 32 个元素一块。权重块 34 字节，激活块 40 字节；K = 1024 时：

- 一个 token 的激活条：`K/32 × 40 = 32 × 40 = 1 280 B`
- 一个输出行的权重条：`K/32 × 34 = 32 × 34 = 1 088 B`
- 每个输出元素摊到的字节 ≈ `1 280 / N_t + 1 088 / M_t`

| tile | 激活摊到的 | 权重摊到的 | 合计 |
|---|---:|---:|---:|
| 64 × 64 | 20 B | 17 B | **37 B** |
| 64 × 128 | 10 B | 17 B | **27 B** |
| 128 × 64 | 20 B | 8.5 B | 28.5 B |

两个方向摊薄的是不同的半边：加 `N_t` 摊薄激活条，加 `M_t` 摊薄权重条。`ffn_down` 的 K 是 3072，一个块要读 491 KB 的激活对 209 KB 的权重，激活已经是大的那边，所以长 K 的形状该加的是 `N_t`；把 `M_t` 翻到 128 反而把大的那半边放大了，实测慢 39%。

算术强度是同一件事反过来看：`2·M_t·N_t·K` 次 int8 乘加除以那些字节。K = 1024 时 37 B/output 的 tile 约 17 MAC/B，27 B 的约 23 MAC/B。Roofline 的平衡点（峰值算力除以峰值带宽）比这两个数高得多，所以两个实现都站在内存这一侧，tile 小的那个离平衡点更远[^3]。

### 34 和 40 都不是 32 的倍数

显存是以 32 字节的 sector 取数的[^4]。34 字节的权重块和 40 字节的激活块都不是 32 的倍数，所以一块要跨两个 sector：为 34–40 个有用字节付掉 64 字节的代价，效率 60–80%；第二个 sector 的尾巴还属于下一行，逐行 gather 用不上。

把同一 chunk 里所有行的块撮到一起连续放，请求就从每行一个跨步地址变成顺序的：64 个块按行跨步要 128 次 sector 请求，chunk 连续只要 80 次。coalescing 是同一件事的另一面：一个 warp 读 32 个连续 4 字节字是 128 字节、4 个 sector；读 32 行各 4 字节是 32 个 sector 换 128 个有用字节。

但这里有个反例：在一台机器上把激活面板按原样 40 字节搬，sector 真的少了 33%，时间一点没变。原因在下一节那张 bank 表里。

### 32 个 bank

shared memory 是 32 个 bank、每个 4 字节，一个 warp 的 32 条 lane 落到 32 个不同 bank 才在一个周期里服务完[^4]。mma 的 fragment 读一次碰八行（`lane >> 2` 选行，`lane & 3` 选字），所以关键是行步距：

| 行距 | bank | 八行互不冲突？ |
|---|---|---|
| 36 B（9 个 word） | `(9·row + q) mod 32` | 是，9 与 32 互素 |
| 40 B（10 个 word） | `(10·row + 1 + q) mod 32` | 否，row 0 和 4、1 和 5 撞 |
| 48 B（12 个 word） | `(12·row + 1 + q) mod 32` | 是 |

36 那个 9 不是随手填的，是避开冲突的最小奇数。原样 40 字节的搬法省了三分之一的 sector，又把两路 bank 冲突带了回来；账面省了三成，实际没动，原因就在这张表里。

### 常驻块数就是「在途的字节」

一个 warp 发出全局读之后只能等，能接着发指令的是另一个 warp。Little's law：在途的字节数 = 延迟 × 带宽[^5]；每个块的暂存大小固定时，唯一能把在途字节撑开的就是更多常驻块。一个 64×64 的 tile，暂存深度 `KD` 决定 shared 用量：`KD=8` 九万四千字节放一块，`KD=4` 四万七放两块，`KD=2` 两万三放四块，也就是 8、16、32 个 warp；实测墙钟 9 539.6、10 340.5、10 567.2 tok/s。第一块多赚 8.5%，后两块加起来只多 2.2%。

反过来，一个 128 行、128 token 的 tile 把每输出字节从 37 压到 27，shared 涨到 73 728 字节只剩一块/SM，它还是比 64×64 快 42%。tile、shared、占用率互相牵制：加大 tile 省字节，同时就少了常驻块。

### 延迟，还是吞吐

吞吐受限的样子是：Memory Throughput 或 Compute (SM) Throughput 接近 100%，占用率接近理论值，流量一减时间就跟着减。延迟受限的样子是：占用率远低于理论，大部分发射周期在等，流量砍掉时间不动。

一个实测截面（`ffn_down`，`KD=2`）：Memory Throughput 76.9%，Compute 27.5%，每个调度器活跃 warp 3.88（上限 12）、可发射 0.19，每条已发射指令等 28.67 个 warp 周期，L1TEX scoreboard 停顿占发射周期的 49.4%，MIO 31.6%。那个 76.9% 不代表 DRAM 满了，是 L1TEX/L2 那条路在只有 3.88 个 warp 喂它的情况下排队。这也就是为什么砍流量不管用、加常驻块管用。

### 一个不按 tile 分活的调度

llama.cpp 的 q8_0 走 `mul_mat_q<8, 128>`，128 行一个块；在这台 48 个 SM 的 GPU 上它的 grid 就是 48 个块，一个 SM 一块，每次矩阵乘后面跟一个 `mul_mat_q_stream_k_fixup`。这是 stream-K：把总工作量切成小片在各 SM 之间连续分，而不是先把 M/N 切成二维网格再让最后一个 wave 半空[^6]，同一段 K 的权重也就按同一次遍历的顺序被各块读到。

拿同一类矩阵乘对一下：一边每类 425 984 次 load 请求、每次 17.2 个 sector、L2 读 4 973 723 个；另一边 851 968 次请求、每次 5.69 个、L2 读 2 459 258 个。块大小的差只能解释其中约四分之一（48/34 × 40/36 ≈ 1.26），剩下的在遍历顺序上。

### 这套算术算不到的地方

这些数字能解释开局的四倍：tile 行数、块的对齐、32 字节的 sector、32 个 bank。算不到的有两样，都在这条线上被测出来过。一次把激活面板的 sector 砍掉三成、一次把 L2 读砍掉三成，墙钟都没动，延迟不认这些字节。另一次，同一段激活在每个矩阵乘里被量化了两遍，A/B 两边一样，差异看不见，直到有人去数发射序列。

所以字节账能解释开头，解释不了后面几步。剩下的要回到两件不太好数的事：一个块能不能被整块对齐地搬走（34 字节的块不能，48 字节的能），以及每一步自己花多少，后者得给中间步骤单独计时。

[^1]: Vaswani et al., “Attention Is All You Need”, NeurIPS 2017.
[^2]: ggml，`ggml/src/ggml-common.h` 的 `block_q8_0` 定义（`ggml_half d` 加 32 个 `int8_t`，共 34 字节）；`block_q8_1` 为 `half2 ds` 加 32 个 `int8_t`，36 字节。
[^3]: Williams, Waterman, Patterson, “Roofline: An Insightful Visual Performance Model for Multicore Architectures”, Communications of the ACM, 2009.
[^4]: NVIDIA, CUDA C++ Programming Guide（CUDA 13.0），global memory 的 32 字节 sector 与 shared memory 的 32 个 bank。
[^5]: Little, “A Proof for the Queuing Formula: L = λW”, Operations Research, 1961.
[^6]: Osama et al., “Stream-K: Work-Centric Parallel Decomposition for Dense Matrix-Matrix Multiplication on the GPU”, PPoPP 2023.