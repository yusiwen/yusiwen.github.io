---
layout: post_page
title: '推理引擎开发记录2#'
categories: ['技术', 'AI', 'minfer']
---

### 测试报告里的假通过

minfer 是一个用 Rust 从零实现的本地 LLM 推理引擎，支持 Metal、CUDA 和 CPU 三种后端；本文记录的坑都出自它的开发过程，代码在 [github.com/yusiwen/minfer](https://github.com/yusiwen/minfer)。

> 2026-08-29，测试套件第一次在 GB10（aarch64 Linux）上跑。一个用例稳定失败；而记录里它在 macOS 上是“通过”的——那份通过来自一次没有声音的跳过。

八月底，我写的测试套件第一次在 GB10 上跑，一个 CPU 对照用例稳定差 18.99。记录里它在 macOS 上是 0.0，于是第一反应是 aarch64 特有的问题。真相是它在 macOS 上从来没有真正跑过：一个 MPS 守卫让它静默返回，测试框架把这个返回记成了通过。真正的错误在测试自己身上——两条路径里，path A 少填了一个 `tail_ids`。

<!-- break -->

### 136 通过，1 失败

8 月 29 日，第一次把完整测试套件放到 GB10 上跑。这台机器买了快1年多了，因为去年到现在一直在北京出差，只能放在家里吃灰。它架构是 aarch64，之前所有工作都在 Apple Silicon 上。最近终于回家了，决定让它出出力，毕竟它功耗小，我调试CUDA kernel也不至于每次都要启动家里的GPU服务器，那实在是浪费电。

跑之前还先修了一个前置问题：Linux 上根本加载不了 GGUF，因为 `MmapFile` 的 `cfg(unix)` 写错了（提交 `8fb88f8`）。修完之后才真正开始。

结果：

```
CUDA   : 136 passed / 1 failed / 1 ignored
plain  : 128 passed / 1 failed / 1 ignored
```

两个套件挂的是同一个用例，`graph_logits_match_forward_real_model`：

```
[prefill] logits max abs diff: 1.899e1
```

18.99。连跑三次，数字一模一样。

### 第一个假设：aarch64

第一反应是“aarch64 特有的问题”。这个判断有依据：记录里这个用例在 macOS 上的结果是 `0.0`，逐位相同。如果同一份代码在两种架构上一个恰好相等、一个差 19，那最自然的解释就是架构相关的行为差异——浮点、SIMD、内存序，任何一个都够。

于是按这条线索查：aarch64 的 f32 归约顺序、NEON 的 FMA 行为、`MpsState` 在 Linux 上的分支。

全部对不上。18.99 太大，不是任何一种数值差异能解释的。

### 一条命令，我的假设全部作废

真正的转折来自一条命令：

```
cargo test -- --test-threads=1 graph_logits_match_forward_real_model
```

只跑这一个用例，不开多线程。macOS 上的结果同样是 `1.899e1`。

也就是说，“macOS 上通过”这个记录是假的。

为什么？这个用例开头有一段守卫：如果 `MpsState::get().is_some()`，直接返回。

`cargo test` 默认并行跑，测试二进制里前面的几十个 Metal 用例早把 MPS 初始化了。等到这个 CPU 对照用例开始跑时，`MpsState::get()` 已经有值，它直接返回。

返回之后，测试框架记为**通过**。于是报告上那个绿勾，代表的是“它什么都没做”。

单独跑时，进程里没有先初始化 MPS，守卫条件不成立，用例真的执行了——macOS 上也差 18.99。

从“aarch64 特有”翻成“与机器无关的逻辑错误”，只用了这一条命令。之前查架构相关的那些方向，全部作废。

### 少填了一个 tail_ids

真正的错误在测试自己身上。

这个用例有两条路径：

- **path A**：手工搭图、手工执行，用来验证 builder → scheduler → execute 这条链；
- **path B**：`forward_cached`，生产路径。

prefill 时 `n_out < nt`（只取最后一个 token 的输出）。为了让最后的 reduce 只处理有效位置，图会创建一个尾部归约的输入 `tail_ids`。path B 填它：

```rust
tail_ids: ((nt - n_out)..nt)
```

path A 没填。`tail_ids` 保持默认值——一个零填充的 buffer。

后果：尾部的 `get_rows` 按 `tail_ids` 取行，取到的是第 0 行，而不是最后一行。这个“prefill 对照”实际比较的是：

```
logits(token_0)          （手工图）
logits(token_{nt-1})     （forward）
```

两个不同位置的 token，logits 差 18.99 是必然的，而且是确定性的。

修法只动测试：path A 按 path B 的写法填 `tail_ids`，并且加上同样的输入存在性检查。生产代码本来就是对的，一行没改。修完之后：

```
[prefill] logits max abs diff: 0.000e0
[decode]  logits max abs diff: 0.000e0
```

逐位相同。

### 0.449 不是 bug

同一天还出现了第二个坑，比第一个更有意思，因为它看起来又是 18.99 那种“逻辑错误”。

修好之后，这个用例在 CUDA 构建上出现了 0.449（prefill）和 0.525（decode）的差。

这次不是 bug。Phase 6 之后，连 `model.forward` 也走图了，所以测试的“参照侧”其实也是图。而在 CUDA 构建里：

- 引擎侧走 CUDA 图；
- 手工侧是纯 CPU。

两个后端各自做 f32 归约，累加顺序不同，差 0.449 是这一类差异的正常量级。两个 greedy token 都一致（12095 / 11）。

判定标准要跟着构建走：

- 纯 CPU 构建：严格 `1e-3`；
- 有 CUDA 的构建：greedy token 完全一致。

macOS 上显示 `0.0`，是因为那个构建根本没开 CUDA feature，两边都是 CPU——它既不是“更准”，也不是“没跑”，而是量了另一件事。

### 跑起来了，但跑的不是那个环境

同一轮里还有两个和“并行”有关的发现，都属于同一类问题：测试跑起来了，但它跑的环境不是它以为的环境。

`prefill_gemm_throughput_profile` 是一个 450 MB、约 20 秒的重型吞吐 profile，它只打印 GB/s 和 TFLOPS，不做任何断言。放在默认套件里，它会和别的测试抢 GPU，数字失真。最后把它标成 `#[ignore]`，要跑时显式带 `--ignored`。

`fused_qkv_matches_unfused_decode` 更隐蔽：它确实在 GPU 上跑，但没加 `metal_test_lock()`。并行时它和别的 MPS 调用互相干扰，fused/unfused 的 greedy token 在两次运行之间翻转。它不报错，只是偶尔红。修法是拿锁，再加显式 `MpsState::init()`。

这类问题和第一个坑是同一个形状：**测试的“通过/失败”只能告诉你结果，不能告诉你它到底跑在哪、跑了没有。**

### 这些教训在别的项目里也成立

这一轮之后，套件的状态是：单线程 152 passed / 3 ignored，并行（默认 14 线程）连跑三次全绿。


我现在看测试报告，会先找那个数字，而不是先找红色。

因为绿色本身不携带信息。它只说“没有失败”，不说“跑过”。一个用例可以连续几十次都是绿的——因为它每次都在第一行返回了。这两种绿在报告里长得一模一样，而且后一种更让人安心，所以更危险。

`skip` 这个状态存在的意义就在这里：它把“我知道我没测”写进报告，让它变成一个可以被看见的缺口。守卫式返回连这点都做不到。

还有那条容差。`1e-3` 不是一个标准，是一句“在我当时那台机器、那个后端上，差得没这么多”。把条件从标准里拿掉，标准就变成了传说。