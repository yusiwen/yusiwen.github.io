---
layout: post_page
title: '推理引擎开发记录3#'
categories: ['技术', 'AI', 'minfer']
---

### 一个不可重入的线程池

minfer 是一个用 Rust 从零实现的本地 LLM 推理引擎，支持 Metal、CUDA 和 CPU 三种后端；本文记录的坑都出自它的开发过程，代码在 [github.com/yusiwen/minfer](https://github.com/yusiwen/minfer)。

> 2026-08-29。同一个测试套件，`--test-threads=1` 全绿，默认并行时偶发 abort。崩溃点在 `cpu_backend.rs:598`，而真正的问题在 `kernel.rs` 的线程池。

同一个套件，加 `--test-threads=1` 全绿，默认并行时偶尔 abort 在 `cpu_backend.rs:598`。先怀疑统一内存被挤爆，实际是 `kernel.rs` 里那个进程级线程池不可重入：第二次提交覆盖了第一次的任务，先返回的调用者销毁了栈上的 `AttnCtx`，而 worker 还在读这块内存。debug 构建会 panic，release 构建静默读到失效内存。

<!-- break -->

### cpu_backend.rs:598

在 GB10 上跑 `cargo test`，偶尔会崩在同一个位置：

```
thread '<unnamed>' panicked at src/graph/cpu_backend.rs:598:21
```

加上 `--test-threads=1`，一次也不复现。

第一反应是内存压力。GB10 是统一内存，测试里又都是真实模型，并行跑几个 P0 级的模型加载，把内存挤爆似乎说得通。但很快就对不上：panic 的类型不是分配失败，是 Rust 对 `slice::from_raw_parts` 的前置条件检查——它检查的不是“还有没有内存”，而是“这块内存现在还算不算有效”。

### panic 说的不是内存不够

`cpu_backend.rs:598` 在 `attn_heads` 里。这个函数做的一件事是把注意力头的输入摊给多个 worker 并行算，参与并行的是一个栈上的结构 `AttnCtx`，里面存着裸指针；worker 拿它去构造 slice：

```rust
std::slice::from_raw_parts(c.va, ...)
```

`from_raw_parts` 的前置条件包括“指针所指的内存必须在返回切片的整个生命周期内有效”。这个检查只在 `debug_assertions` 下存在——也就是说：

- debug 构建：调用者已经返回、对象已经销毁，worker 还去构造 slice → panic；
- release 构建：没有检查，读到一块已经失效的内存，结果取决于那一刻堆上恰好是什么。

release 不报错这件事，比 debug panic 严重得多。

### 单次提交的协议

线程池在 `src/kernel.rs`，是一个进程级的 `Pool`，用 `OnceLock` 保存。`par_for` 和 `cpu_quant_matmul` 都走它，池子的状态是三样东西：`job`、`gen`、`done`。

提交的流程很短：

1. 把任务写进 `*pool.job`；
2. 把共享的 `gen` 加一；
3. 自旋等 `done` 增加。

这套协议只支持**一次一提交**，而且不可重入。两个提交同时发生时：

```
t0   A: job ← A；gen = 1；spin on done
t1   B: job ← B；gen = 2；spin on done        ← 覆盖了 A 的任务
t2   worker 完成的是 B 的任务；done 增加
t3   A 看到 done 变了，以为自己的活干完了，返回
t4   A 栈上的 AttnCtx 被销毁
t5   还有 worker 在执行 A 的区间，读 c.va —— 那块内存已经不属于 A
```

关键在 t3：`done` 是**共享**的，A 没有办法判断“这次增加是不是我这一批的”。它看到计数器动了，就返回了。

`--test-threads=1` 时永远只有一个调用者，这个窗口不存在。正常推理也只有一条 forward 流，同样碰不到。

### 一把门锁

修法是给 `Pool` 加一把门锁，把 submit → wait 整段串行化：

```rust
gate: Mutex<()>
```

`par_for` 和 `cpu_quant_matmul` 在提交前拿锁、等完再放。worker 线程不拿这把锁——它们只读 `job`——所以不会死锁：提交者持锁期间一定能等到自己这一批完成，而 worker 不需要锁就能干活。单流路径上，这把锁永远没有竞争。

### 让测试能红

修完加了一个回归用例 `par_for_concurrent_submissions_safe`：

- 8 个线程，每个线程对自己的 `[0, 64)` 区间 `par_for` 写入同一个标记；
- 跑完检查每个区间是不是**全部**由自己的标记组成。

验证方式是故意把门去掉：

| 门 | 结果 |
|---|---|
| 去掉 | 稳定报 `mixed/corrupt range` |
| 加回 | 稳定通过 |

这个测试在修好之前是红的，在修好之后是绿的。这一点比“跑通了”重要——一个从来没红过的测试，不能证明它守住了什么。

### 那句“我们的用法不会并发”

回头看，最值得记的不是 Mutex，是那句“我们的用法不会并发”。

它是一句关于**用法**的假设，被当成了关于**代码**的保证。代码本身没有任何地方声明“只能单线程调用”，而测试框架默认就会并行，服务端将来也会有多 slot。这个假设不需要被推翻，只需要换一个调用者。

### 这些教训在别的项目里也成立

我现在对“我们的用法不会并发”这句话有点过敏。

它可能是真的，但它说的从来不是代码，是**当下谁在调用它**。代码不会因为你这样用就变成线程安全的；它只是暂时没被别的方式用过。而测试框架默认并行，服务端总会加第二个 slot——这两个变化都不需要通知你。

这次还算幸运：它在 debug 下 panic 了，属于大声报警。真正贵的是 release 下那个版本——没有崩，没有报错，内存静默地坏掉，几周后以另一个症状出现，而那时已经没人记得它跟哪次提交有关。

所以并发的东西我现在只认一个证据：把修复去掉，测试必须红。读过觉得没问题，不是验证，是印象。