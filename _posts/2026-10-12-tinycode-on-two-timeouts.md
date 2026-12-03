---
layout: post_page
title: 'Coding Agent 开发记录1#'
categories: ['技术', 'AI', 'tinycode']
---

### 一个超时字段的两种含义

> `// openAIRequestTimeout bounds one non-streaming request, body included.`
>
> 这段注释是对的。错的是它被拿来管了两种请求 —— TinyCode `CHANGELOG`

TinyCode 是一个用纯 Go 从零写的终端编码智能体：自带 CellGrid TUI、MCP 客户端、网页抓取与 LSP 诊断，编译成单个二进制。本文记录的问题都出自它的开发过程，代码在 [github.com/yusiwen/TinyCode](https://github.com/yusiwen/TinyCode)。

2026 年 10 月，OpenAI 兼容 provider 里有一行配置同时管着普通请求和流式请求：`http.Client{Timeout: openAIRequestTimeout}`。后果是流式生成会被截断——不是“偶尔慢”，而是**总时长被硬性砍掉**。这件事牵扯出三个缺陷：截断、一个永远不可能触发的上限、以及一次“修好之后反而挂住”的修复。

<!-- break -->

### 一条 30 毫秒的流，在 102 毫秒被切断

先做一个最小实验：起一个本地服务，每 30 毫秒发一行 SSE，总共 10 行，健康响应应该在 300 毫秒左右完成。

实际结果：

```
error: Client.Timeout or context cancellation while reading body
elapsed: 102ms
```

102 毫秒。既不是 300 毫秒，也不是 120 秒——因为这里还有 `context` 的层叠超时。关键是错误文本：`reading body`。它说明被计时的是**读响应体**这一段，而不是“从发出请求到收到响应头”。

### Go 里 `http.Client.Timeout` 管的是什么

文档写得清楚：`Client.Timeout` 覆盖“从请求开始到读完响应体”的**全过程**，包括连接、重定向、以及读取 body。

对一次普通请求，这正好等于“这次请求最多允许多久”。

对流式响应，这就变成了“**整段生成的总时限**”——第一次返回头之后，计时器还在走，模型每吐一个 token 都消耗同一个预算。

而文件里的意图是“单次请求的最长等待”，注释里也写着 `one non-streaming request, body included`。代码把注释里的限定词（non-streaming）丢了，把同一个 `http.Client` 给了两种请求形状。

这类错位的麻烦在于：**它不会报错，只会在长输出上体现**。短回答、小请求、测试夹具都跑得很好；只有在真的让模型写完一整段代码时，用户看到的是“回答写到一半没了”，而错误信息指向的是网络。

### 第二个受害者：永远到不了的 idle 上限

同一个计时器还让另一个机制失效了。

流式路径上本来有一个 idle watchdog：每收到一行就重置，超过一定时间没有新行就判定“流静默”。它的语义是对的——**按进展计时**，而不是按连接计时。

但两个上限的默认值都是 120 秒，而 client timer 从请求开始计时、idle watchdog 从最后一行开始计时。只要来过一行，client timer 就一定先到，idle watchdog 永远没有机会触发。

更麻烦的是测试：测试里把 idle 侧缩小了，请求侧保留 120 秒，于是“idle 能被触发”这件事**只在测试里成立**。生产配置下，它是一次也不会执行的代码。

这和之前写过的“测试报告说通过，其实它根本没跑”是同一个形状：机制存在、有测试、测试是绿的，但它测的那条路径和线上走的那条不是同一条。

### 第三个：修好之后，流静默变成“成功返回半截”

为了拿到 provider 上报的 usage，SSE 解析器改成读到 `data: [DONE]` 才结束（`49964e2`，10 月 10 日）。这个改动本身是对的——usage chunk 在 `finish_reason` 之后才到，提前返回就永远拿不到它。

问题是它**删掉了 `finish_reason` 的提前返回，却没有补上等价的上界**。

于是出现一种端点：发完完整答案，然后保持连接不关。客户端等满 120 秒，而且——这是最糟的部分——**已经拿到的文本被当作成功答案返回了**。用户看到一条正常回答，只是等了很久；程序里没有任何地方知道这条回答其实是“超时截断”的产物（issue #176）。

### 修法：计时器绑在“进展”上，不绑在连接上

`6dd5ff3`（10 月 12 日）把计时器从 client 上拿掉：

- **流式路径**：唯一的界限是 idle watchdog，它也覆盖“等响应头”的那一段；
- **批处理路径**：没有中间进展可看，于是在同一个 request context 上挂一个 watchdog，错误里直接说出边界（`no answer within 120s`）；
- **传输层**：保留 dial、TLS 握手这些相位限制；
- **client 上不再有任何 bound**——这样“把 client timer 调小一点”这种改动就没法再把这两个缺陷引回来。

现在的常量分成两个，注释也分开了：

```go
// openAIRequestTimeout bounds one non-streaming request, body included.
openAIRequestTimeout = 120 * time.Second
// openAIIdleTimeout bounds the wait for the next line of a streaming
// response.
openAIIdleTimeout = 2 * time.Minute
```

### 长时生成是常态，不是异常

把这件事放回 coding agent 的形态里，它就不是“偶发超时”了。编码 agent 的一次工具调用，经常要吐出一整个文件、一个跨多文件的 patch；几千 token 起步、几万 token 不稀奇。在这种负载下，任何“总时长上限”都会误伤**正确且健康**的生成。

主流实现因此把时限拆成两种语义：**单次请求**的上限（等响应头）和**读流**的空闲上限（两次进展之间的间隔）。前者防“服务器不响应”，后者防“连接卡住”，两者的计时起点不同——这一点在 OpenAI 兼容层尤其重要，因为同一个 `http.Client` 很容易被当成“一个请求对象”复用，而它其实管的是连接与 body。

还有一个协议层的范式：`finish_reason`、usage chunk、`data: [DONE]` 三者的顺序不是稳定契约。有的端点先给 `finish_reason` 再给 usage，有的把 usage 单独成一个 chunk，有的发完就保持连接。把“协议结束”和“语义完成”混为一谈，就会出现 TinyCode 遇到的那一幕：文本已经完整，程序却还在等。

对 agent 来说，provider 层不是“HTTP 客户端”，而是**可中断、可观察、可计费**的流——这三个能力各自需要一个时钟，共用一个就会互相吃掉。

### 可以带走的四条

1. **超时的语义要绑在一次可预期的进展上。** “整段生成最多 120 秒”和“两分钟没有新行就失败”是两件事，前者会惩罚正确答案，后者只惩罚卡住的连接。
2. **一份配置服务两种请求形状时，要分别检查它对两种形状的含义。** 名字里带 `Request` 的字段，未必对 `Response` 也成立。
3. **删掉一个提前返回，必须同时补上一个等价的上界。** 否则默认行为就变成了“无限等待”，而且它不会报错，只会变慢。
4. **测试里调小的那个参数，生产里可能是另一个。** 如果 idle 和 request 两个上限在测试里是 1 秒对 120 秒、线上是 120 秒对 120 秒，那这个测试守住的只是测试自己。
