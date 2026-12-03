---
layout: post_page
title: '推理引擎开发记录5#：一次被循环顺序污染的批处理测量'
categories: ['技术', 'AI', 'minfer']
---

### 一次被循环顺序污染的批处理测量

minfer 是一个用 Rust 从零实现的本地 LLM 推理引擎，支持 Metal、CUDA 和 CPU 三种后端；本文记录的坑都出自它的开发过程，代码在 [github.com/yusiwen/minfer](https://github.com/yusiwen/minfer)。

> 2026-11-17。同一个内核、同一组权重，1 个 token 和 16 个 token 的每 token 成本差 2.4 倍。而第一版仪器告诉我，只差 3%。

prefill 一次要出十几个 token，同一份权重本该被复用。我写了个最简单的测量：同权重跑 1 个 token 和 16 个 token，比每 token 的成本。第一版读数是 0.97x，看起来批处理在这台机器上毫无收益。真因是权重解包被写进了 token 循环，同一个块被解了 16 次。把两层换过来，0.42x。

<!-- break -->

### 一次看起来很普通的测量

prefill 和 decode 的成本结构不一样。decode 一次只出一个 token，权重要从内存里流一遍；prefill 一次出十几个、几十个，同一份权重理论上可以喂给所有 token。

所以“批处理到底省多少”这个问题，是一个可以直接量的东西：同一个打包好的权重矩阵，跑 1 个 token，再跑 16 个 token，各自除以 token 数，比较每 token 的时间。

`q4_0` 的块很小：18 字节，一个 f16 的 scale `d`，加 16 字节的 4-bit 权重，一共 32 个元素。矩阵乘时，内核要先把块解包成 f32，再和激活做点积。

第一版仪器跑出来是 **0.97x**。

每 token 只比单 token 便宜 3%。换算成总量：16 个 token 花了 15.5 个单 token 的时间——批处理几乎什么都没省。

这个数字读起来是“在这台机器上，批处理没用”。我差点把它写进书里。

### 解包写在 token 循环里

写之前先问了一句：为什么？

q4_0 的权重块一旦解包，16 个 token 应该复用同一份结果。权重的字节数不随 token 数变，解包的工作量也不该随 token 数变。如果每 token 成本几乎不变，那只可能是解包被做了 16 次。

把内核的内层循环摊开：

```text
for each token:              ← 外层是 token
    for each weight block:
        unpack block         ← 每个 token 都解一次
        dot(activation, block)
```

权重块的数量是固定的（模型的维度决定的），而解包被放在了 token 循环里面。token 越多，同一个块就被解包越多次；批处理本该带来的复用，正好被这个顺序吃掉。

把两层换过来：

```text
for each weight block:       ← 外层是权重
    unpack block             ← 一次
    for each token:
        dot(activation, block)
```

同样的测量，结果是 **0.42x**：每 token 的成本是单 token 的 42%，16 个 token 总共只花 6.7 个单 token 的时间。

从 15.5 到 6.7，差的就是那 16 次重复解包。

### 错的那一版，答案是对的

这个错误最麻烦的地方，不是它多难发现，而是它**看起来完全正常**。

错的那一版，每个输出元素都是对的。它通过了 identity gate——生成 token 的哈希和参照实现逐位相同。代码里没有任何异常路径，也没有警告。它只是把同一份工作重复做了 16 次，然后诚实地报告了这个开销。

> a kernel with transposed loops still returns the right answer, still passes the identity gate, and still produces a number worth acting on - in the wrong direction.

正确性检查和性能测量是两根独立的轴。前者只回答“值对不对”，不回答“这个值是怎么算出来的”。一个转置的循环，答案对、代价错，而报表上两列都是好的。

### 一个合理的故事就够骗过人

回过头看，这个错误之所以能发生，是因为仪器和被测对象贴得太近：解包是我刚写进去的，循环顺序是我自己排的，而“16 个 token 和 1 个 token 一样贵”这个结果，刚好又符合“小模型在 GPU 上可能受调度开销限制”这个模糊预期。

一个数字只要有一个听起来合理的解释，人就不会再去检查它。

三条规则：

1. **惊讶的数字先做配对对照。** 只改一处（循环顺序、线程到数据的映射、是否复用缓冲区），再测一次。如果差 2.4 倍，那就是这一处的功劳。
2. **写结论之前先解释机制。** “16 个 token 和 1 个 token 一样贵”必须能对应到一个具体的机器行为：谁在重复做什么。对应不上，它就是仪器的属性，不是机器的属性。
3. **正确性列不能替你抓这个。** 它守的是值与参照的一致性，不是实现的效率。两件事要用两套证据。