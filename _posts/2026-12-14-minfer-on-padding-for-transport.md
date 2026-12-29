---
layout: post_page
title: '推理引擎开发记录8#'
categories: ['技术', 'AI', 'minfer']
---

### 多花了 41% 的字节，快了一半

minfer 是一个用 Rust 从零实现的本地 LLM 推理引擎，支持 Metal、CUDA 和 CPU 三种后端；本文记录的坑都出自它的开发过程，代码在 [github.com/yusiwen/minfer](https://github.com/yusiwen/minfer)。

> a layout change is only worth its bytes if it makes the **transport** cheaper, and the transport's unit is the alignment the block already has.
>
> `docs/CUDA-PREFILL-GEMM-CAMPAIGN.md`，2026-12

上一篇（[推理引擎开发记录7#]({% post_url 2026-12-04-minfer-on-a-premise-that-did-not-survive %})）留下半句话：预填充比 llama.cpp 慢 2.4 倍，时间只在 Q8_0 的 GEMM 一个内核里。这一周先把 llama 的计数器按同一套协议重取，发现差距只剩 sectors 这一项；然后为了补它，先砍掉三成字节（`pp2048` 一点没动），再给权重加上 41% 的字节，从 10 807 冲到 15 335 tok/s。中间隔着一次移植，结果正确但慢一倍：Q8_0 的块宽 34 字节，payload 落在 offset 2，没有一种合法的 `cp.async` 能搬它。

<!-- break -->

### 在同样的协议下把 llama 计数器测一遍

上一轮那个 3.03× 的 sectors 是从旧记录里继承来的，不是同一台机器上测的。12 月 8 日补了这一课：同一条 `ncu` 命令，只把 `--kernel-name` 换成 `regex:mul_mat_q`，llama 那边用 `llama-bench -p 2048 -n 0 -r 1 -ub 2048 -fa on`。本地的 llama.cpp 已经往前走了，另开 worktree 编了当时的 anchor `ca3d5a3e1` 核对过：17 131 tok/s，当前 checkout 16 667，sector 数差在 1% 以内。

| | llama.cpp `mul_mat_q` | minfer `mmq_nt_kernel` | |
|---|---:|---:|---:|
| sectors，最大类 | 4 849 664 | 20 447 232 | **4.22×** |
| sectors，中等类 | 2 424 832 | 10 223 616 | **4.22×** |
| 指令数，最大类 | 20 615 168 | 44 302 336 | 2.15× |
| **每条 sector 的指令** | **4.25** | **2.17** | 我们更省 |

看完最后一行我停了一会儿：按指令算我们是省的那边，它只是搬的字节正好是四分之一。上一轮那个「总指令多 2.22 倍」，到这里就是 sectors 的另一种数法。剩下的变量只有一个：每个输出元素要过多少字节。

### 砍掉三成 sectors，wall 没动

12 月 9 日，把 A 侧（激活）的暂存从「逐元素 scatter 进 mma fragment 布局」换成「照原样搬 40 字节的块」：一个 chunk 的 A 面板是 64 token × 40 B = 2 560 B，chunk-major 平面让它连续，于是每行变成五个 8 字节 load，shared 里也是原始的 40 字节一行，scale 和 sum 就在行内 offset 0 和 36，fragment 按 `row*40 + {4,20} + 4*(lane&3)` 读。

位级一致，sectors 全类降 33%（`attn_q` 从 20 447 232 到 13 631 488），指令涨 12%。五轮交替，两个二进制：baseline（scatter 暂存）10 762.0 对 panel（原样 40 字节块）10 742.7 tok/s，0.9982×。

这一下还把上一轮的规则废了：「每 1M sectors 约 40 µs，所以只有少 sectors 能动 wall」。那条拟合是拿不同 shape 比的，宽 shape 读的 sectors 多，做的 mma 也多；这次只改一处，因果就反过来了。

嫌疑只剩 shared 的路径。算一下 bank：shared 是 32 个 bank、每 bank 4 字节，一个 warp 的 32 条 lane 落到不同 bank 才在一个周期里服务完。mma 的 fragment 读一次碰八行（`lane >> 2` 选行，`lane & 3` 选字），所以全看行步距：

| 布局 | 行距 | lane (row, q) 的 bank | 八行互不冲突？ |
|---|---:|---|---|
| 原来的 fragment 布局（`MMQ_WS = 9`） | 36 B | `(9·row + q) mod 32` | 是，9 与 32 互素 |
| 这次的原样 40 字节块 | 40 B | `(10·row + 1 + q) mod 32` | 否，row 0 和 4、1 和 5 撞 |
| 48 字节对齐行（还没试） | 48 B | `(12·row + 1 + q) mod 32` | 是 |

原来那个 9 不是随手填的，是能避开冲突的最小奇数。40 字节的块省下三分之一的 sector，顺手又把两路 bank 冲突带回来。我猜省下的时间都让它抵消了。

### 34 字节的块，装不进任何对齐的搬运

同一条路在权重侧也试了。q4_K、q6_K 在 raw 面板内核上一直赢（1.06–1.13×），以为把 Q8_0 塞进去就行。12 月 13 日实现完，`cuda_prefill_mmq_parity` 绿了，这是第一个正确的 q8_0 raw 臂，然后：

```
base（native kernel）   10 626 tok/s
q8_0 raw 臂              5 242 tok/s
                        0.4933×
```

把 `KDR` 降到 2、给更多常驻块，还是 0.4933×。慢跟占用率无关，是搬运不行。

| | q4_K 臂（赢） | q8_0 臂（输） |
|---|---|---|
| 权重单位 | 144 字节 super-block | 34 字节 block |
| 每行暂存 | 9 次 16 字节 `cp.async` | 17 次 u16 拷贝 |
| fragment 读 | 一个 `uint32` | 每个字两次 u16 加一次移位 |

差别在块自己的形状。144 是 16 的倍数，也只以 16 为单位；Q8_0 的块是 `d`（2 字节）加 payload（32 字节），payload 在 offset 2。`34·j` 对奇数 j 是 2 mod 4，`cp.async` 的 4、8、16 字节三档都要求对齐，连最小那档都有一半的行不合法；32 位的 shared 读落在 `2 + 4w` 也不合法，热循环里只能拆成两条 16 位读再拼。唯一对齐的搬运是整块 chunk-major 面板（64 块 2 176 字节），12 月 11 日量过，中性。

所以「Q8_0 的权重 GEMM 挪不到 raw 面板上」是块的形状决定的，调参救不回来。要让搬运合法，只剩一个办法：重新排一个对齐的权重平面。

### 那就多花点字节

12 月 14 日上了 48 字节的 padded 块：payload 32 字节挪到 offset 0（16 字节对齐），`d` 放到 offset 32，一个块占 48 字节。比 raw 的 34 字节多 41%，比 40 字节的激活平面多 20%。这 41% 我在记录 144 那条路上拒绝过一次，理由是字节太贵。

先把平面接上、证明位级一致，这里碰上一个 bug。GGUF 的 Q8_0 块是 `d` 在前、payload 在后，padded 块反过来，`pack` 却照原位拷了，两半调了个头。双射测试一直绿：移位也是一种置换，只证明没丢数据。最后分两步定案：确认 `.cu` 改了真的会重编（archive 的 stamp 变了），再把平面头几个字节从设备拷回来跟 host 的打包结果逐字节比，全等，嫌疑才落回打包器。

然后是内核。raw 宽内核（128 token × 128 行 tile，两边都用 `ldmatrix.x4`，shared 是 XOR swizzle）加了一个 `Q80` 臂：48 字节的槽正好是 padded 块的 payload，每个（行，chunk）两次 16 字节拷贝，没有 nibble 运算，没有重打包；scale 从 offset 32 取，A 侧、swizzle、rescale 没动。

第一次量出来是 0.9975×，像个空结果。其实 dispatch 的开关放在只有 q4_K 会进的那个块里，面板内核根本没启动，`ncu` 的原话是 *No kernels were profiled*，那次 A/B 是拿 native 路径跟自己比。把开关挪到 `launch_mmq_nt` 前面：

```
attn_q         1 771 129 → 818 425 cycles    (−53.8%)
ffn_down       2 487 919 → 1 240 033 cycles  (−50.2%)
pp2048         10 807 → 15 335 tok/s         (×1.419)
```

对 llama 的差距从 2.17× 收到 1.52×。接着默认打开，`pp2048` 15 835 对同一会话 llama 的 23 295，1.47×；40 个 token 的贪心输出逐字节相同。开默认那天整套测试挂了两个 raw 用例，跟内核无关：padded 平面的映射表只拿权重的设备指针当 key，而设备指针在模型卸载后会被回收，一套测试里连着加载几个模型就撞上了。补上 shape 校验才过。

### 多花的 14 个字节换来了什么

方向在这一周里变了两次。先少搬字节，搬少了也没快；后来多搬 41%，快了 42%。多出来的 14 个字节让块对齐到 16 字节，能被两次 `cp.async` 整块搬进 shared；省下的那 14 个字节做不到这一点，只会在热循环里变成两条 16 位读加一次移位。

赢的那 1.42 倍其实有两半：128 行、128 token 的 tile 把每个输出元素摊到的激活字节从 37 压到 27；48 字节的槽让权重能被对齐地搬走。两半都得有那个 padding 才成立。顺带推翻的还有上一轮的一个说法：这个面板内核用 73 728 字节 shared、1 块/SM 的时候就赢了一大半，占用率不是它的杠杆，那 +8.5% 只对 native 那套几何成立。

### 这几条在别的形状上也成立

改布局的第一目的，是让数据能整块搬走，省字节还在其次。对齐好、能整块搬的格式，多占四成字节也值；对不齐的，省下的字节到了热循环里会变成两条 16 位读。

看到空结果，先证明内核真的跑了。开关打开不等于代码运行；`ncu --kernel-name` 认到名字，或者计数器动了，才算量了一次。

现在写这种布局改动之前我会先问一句：这个块对齐到几字节？如果答案是 2，后面所有省字节的计算先放下。