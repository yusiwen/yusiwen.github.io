---
layout: post_page
title: '推理引擎开发记录7#'
categories: ['技术', 'AI', 'minfer']
---

### 一个被自己的数据推翻的优化前提

> the premise was falsified, the class target was wrong, and the remaining levers are cluster-scoped or data-flow-scoped, not parameter-scoped.
>
> #882 收尾评论，2026-12-04

minfer 是一个用 Rust 从零实现的本地 LLM 推理引擎，支持 Metal、CUDA 和 CPU 三种后端；本文记录的坑都出自它的开发过程，代码在 [github.com/yusiwen/minfer](https://github.com/yusiwen/minfer)。

2026 年 12 月 2 日，我开始着手解决一个关于优化`ffn_down` 性能的 issue ，花了2天一共推进了五个阶段：后四次的结构改动全部回滚，其中一次连数值校验都没过。这次失败的优化最终落地 +26.4%的性能提升，但是却不是我自认为的问题——关闭之后的一次归因，把原因说得更清楚了。

<!-- break -->

### 一个看起来无懈可击的前提

Issue #882 的标题，写的是「the `ffn_down` tile/staging redesign (instructions, not sectors)」。前半句是我计划的目标，后半句是我对这个性能问题的判断。

我判断的依据很硬：

```bash
sudo -n ncu --kernel-name regex:mmq_nt_kernel \
  --launch-skip 0 --launch-count 7 \
  --metrics gpu__time_duration.sum,\
l1tex__t_sectors_pipe_lsu_mem_global_op_ld.sum,\
smsp__inst_executed.sum \
  /lib/ld-linux-aarch64.so.1 --library-path /usr/lib/aarch64-linux-gnu:/usr/local/cuda-13.0/lib64 \
  ./target/release/minfer bench -p 2048 -n 0 -r 1 --n-ctx 4096 <model.gguf>
```

我通过ncu测量的结果中`ffn_down` 的 mma 数与 llama.cpp 完全相同，都是 1 572 864；总指令数是它的 2.22 倍，LSU 3.37 倍，global-load sectors 3.03 倍。

同样的矩阵乘，指令多了一倍多，慢的那部分就是指令——这个推理看不出漏洞。我据此写了五阶段计划，每阶段预注册一个 bar，并加了一条：没达到就记录并回滚。

现在回看，真正兑现的只有 phase 1 的 occupancy，而它排在最前的理由与「指令」无关：`KD=8` 的 94 208 B 只够一块/SM，`KD=4` 的 47 104 B 能放两块。

### 两次砍指令，wall 都没动

第一次砍 A 侧的搬运：用 4 字节 `cp.async` 把激活值直接拷进最终 tile 布局，绕过寄存器，并把下一 tile 的拷贝与当前 mma 重叠。

async 三次 10 642.3 / 10 530.7 / 10 504.6，同一棵树的同步版本三次 10 591.1 / 10 560.1 / 10 590.8，回滚后重测 10 635.6。四段区间互相重叠，全在 ±0.9% 以内。

第二次砍得更狠。先跑了一次 PC 采样（116 769 个样本）：

| stall 原因 | 样本 | 占比 |
|---|---:|---:|
| `long_scoreboard`（全局加载延迟） | 37 627 | 32.2% |
| `mio_throttle`（MIO 队列满，shared 压力） | 36 847 | 31.6% |
| `barrier` | 14 371 | 12.3% |
| `lg_throttle`（load/store 队列满） | 11 167 | 9.6% |

31.6% 的 MIO 停顿指向另一头：mma 循环里每个字一次 `LDS.32`。把 A 片段读成 8 字节（`int2` 对），shared-load 指令从 7 864 320 降到 6 291 456（−20%），总指令因地址计算多了 4.8%。

wall：10 677.7 → 10 655.5，0.9979×。

当时的结论是：**MIO 停顿是带宽，不是发射**——读宽只减少指令数，不减少字节。

### 目标类也选错了

phase 2 三次尝试落空之后，才回头做早该先做的事：按 shape 把 GEMM 时间分桶。

| grid | 类 | 占 GEMM 时间 |
|---|---|---:|
| (32, 48) | `ffn_gate`、`ffn_up` | 46.8% |
| (32, 32) | `attn_q` | 31.1% |
| (32, 16) | `attn_k`、`attn_v`、`attn_o`、`ffn_down` | 22.1% |

`ffn_down` 是**每次 launch 最差**的那一类，这点没错；但它只是 22.1% 那一组里的四分之一。时间在宽 shape 上——那里 `od/tile` 给出 48 和 32 个 `bx` 块，都在重读同一片权重。

「最差的类」和「总量的瓶颈」是两个东西：前者是 per-launch 的比值，后者是份额乘次数的积分。

顺着这个方向把 token tile 翻到 128（`BI=128`），`bx` 减半——实测 6 642.4 对 10 806.8，0.6147×，慢了 39%。占用率和寄存器都和对齐版本相同，sectors 却涨了三倍：长 K 形状下放大的是已经更大的激活面板，不是权重。

### 第四次连 parity 都没过

反面试的是把 B 方向也翻倍（`BJ=128`），摊薄 A：`attn_q` 每个输出行的字节会从 2 368 降到 1 728，−27%，值得一试。

它没走到 wall，数值校验先拒绝了：

```
mmq_w80: max diff 29.69598 at 2072 (got 0, want -29.69598)
```

下标 2072 对应 (i=29, j=42)，落在第三个 warp 的第 32–47 行、第 29 个 token 上——那块 mma 或 rescale 没执行，或片段被填了零。修掉 scale 索引后同一下标仍失败，嫌疑落在 B staging 的 group offset 与 `wm ≥ 2` 的行基址上。

这次没有 wall 数字。按预注册的规则，没有数字的探针既不算赢也不算输——但它花的是同一个预算，所以同样触发停止条件。

### 从测不准的 bar 到三条 ref

拿来当 bar 的数字本身不可复现。

记录 123 里 `ffn_down` 的目标是 248.4 µs/launch，按 1 600 → ≤ 730 判。重取 per-class 表时，`attn_q` 是 848.6 / 853.4 / 807.1 µs，记录里是 246.8——3.3 倍；`attn_k` 差 1.6 倍。

三个可能都靠跑排除：`--launch-skip 193` 跳过第一遍，数字不变；`--clock-control none` 重跑仍是 807.1，SM 实际跑到 2 509 MHz；流量也对得上（20.4 M sectors / 43.3 M 指令，对 21.5 M / 42.7 M）。

所以那 1.6–3.3 倍是与形状相关的协议因子，没有开关能复现。一个测不准的 bar 比没有 bar 更糟：你会为一个幻觉反复修改正确的代码。

记录 136 换掉了它：一次 capture 认出七类，得到两条拟合——

- **时间 ≈ 每 1 M sectors 40 µs**（39.5 / 43.5 / 41.5 / 38.5）；
- **指令 ≈ 每 sector 2.17 条**。

第二条回答了标题里的问题：**2.22× 的指令差不是独立缺陷**。指令数就是 sectors 的 2.17 倍：2.22× 指令和 3.03× sectors 是同一件事——所以两次「砍指令但不动 sectors」的探针纹丝不动，而砍 sectors 的改动拿到了 +12.9%。

新的 bar 三条一起看：`ffn_down` 每 launch 的 global-load sectors（ref 30 670 848）、指令数（ref 65 667 072）、`pp2048` 的 wall（ref 10 677.7 tok/s）。**只动指令数、不动 sectors 和 wall 的改动，在实现之前就该被拒。**

### 真正兑现的那 26.4%

做 `pp2048`（0.6B Q8_0、f16 KV）：

| 步骤 | tok/s | 增量 |
|---|---:|---:|
| 起点 | 8 448.8 | — |
| chunk-major 权重与 A 平面 | 9 541.6 | +12.9% |
| `KD=4`（两块/SM） | 10 340.5 | +8.4% |
| `KD=2`（四块/SM） | 10 590.8 | +2.4% |
| 今天 | 10 677.7 | 合计 +26.4% |

≈13% 来自字节，≈12% 来自占用率；没有一分来自指令流。每一步都过了逐位 parity。

占用率那一步还有个细节：kernel 注释早就写着「在负载下测过，`KD=4` 更快——换到安静的 GPU 上再验」。负载下它不成立；在空载设备上（0%、208 MHz、无计算进程）它翻转了：9 541.6 → 10 352.0，1.0850×。**同一个结论在两种条件下符号相反**，错的是把条件当成了背景。

### 剩下的杠杆

Issue #882 关闭时留下的两个结构候选，现在挂在 #894 名下：

- **cluster 级**：让一个 thread block cluster 共享一份 B tile；
- **panel-wide staging**：照 llama.cpp 的 `mmq-load-tiles` 做整面板暂存。

它们的第一件事不是写代码，而是把 llama.cpp 的 per-class sector 数在**同一个协议**下重取一遍——让那个 3.03× 是被测出来的，而不是从旧记录里继承来的。

`BJ=128` 的 parity bug 也能从最后一条评论的探针重建，需要一次专门调试。

### 教训

这次优化的失败里最该记住的，不是 CUDA 的什么原理，而是是我那么相信一个自己没验证过的因果这件事本身。

1 572 864 个 mma 对得上，2.22 倍也是真的。但“所以慢在指令”这句话，从来不是数据说的，是我自以为的。数据只说了两件事：指令多，而且慢。中间那一步是我补的，因为它听起来太自然了。

后来那两条拟合把这件事讲明白了：指令数是 sectors 的 2.17 倍。不是两个问题，是一个问题的两种量法。我砍了两次指令，wall 纹丝不动——不是运气，是那个量根本不存在。

所以我现在会先问一句：这两个计数器，会不会只是同一个东西的两种数法。这个问题的成本是一次 profiler，而它省下的是四次回滚。

至于止损，我原来觉得是纪律，是习惯，但是经过这次的教训，现在它应该是是设计的一部分。本来想着偷个懒省掉费事 profiling，凭直觉去优化最终只能事半功倍，得不偿失。
