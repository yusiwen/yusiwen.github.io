---
layout: post_page
title: 'Coding Agent 开发记录6#'
categories: ['技术', 'AI', 'tinycode']
---

### 四份关于自己的说法

> an omission its row count hid
>
> TinyCode `CHANGELOG`

TinyCode 是一个用纯 Go 从零写的终端编码智能体：自带 CellGrid TUI、MCP 客户端、网页抓取与 LSP 诊断，编译成单个二进制。本文记录的问题都出自它的开发过程，代码在 [github.com/yusiwen/TinyCode](https://github.com/yusiwen/TinyCode)。

一个项目会反复地“谈论自己”：版本号、工具有几个、示例配置怎么用。这些句子没有一行是可执行代码，因此也没有任何测试会读它们。2026 年 10 月到 12 月，TinyCode 在这四件事上各错了一次，而且错法不一样。

<!-- break -->

### 打对了 tag，发布的树不对

v0.0.8 打上了 tag，而 README 里的版本徽章还写着 v0.0.7。

tag 是对的，被发布出去的那棵树不是。没有任何东西注意到，因为**徽章不被任何测试读取**。

修法不是“这次改对”，而是加一道门：发布任务在编译任何东西之前先跑 `internal/release -check`。它在三种情况下失败：

- changelog 最新的一段不是这个 tag；
- `internal/release/version.go` 里列出的某个 claim 写了别的版本；
- 某个 claim **找不到**了——徽章不再匹配也算漂移。

第三个条件值得单独说。一个“检查某句话写了当前版本”的门禁，如果那句话被删掉了，检查会静默通过。所以 claim 必须一处一处列出来，并且**找不到也算失败**。

### 24 行，25 个工具，26 个工具

`CODEBASE.md` 里有一张表，标题叫 “Complete Tool Name Registry”，手写的。

它不完整：`web_extract_browser` 在 `main.go` 里注册了，表里没有这一行。（issue #188）

最麻烦的地方是行数把缺失藏住了：那张表算上动态的 `mcp_*` 行一共 24 行，于是读者数出来的数字，正好和文档里写的“24 个工具”一致——**行数一致掩盖了内容缺失**。

同一轮还发现第三个数：README、CODEBASE、AGENTS 都说 25 个工具，而注册表列的是 26 个（`run_tests` 加进去了，数字没加）。

修完之后的守法是两层：

- `tool/documented_tools_test.go`：表格对代码；
- `TestTheDocumentedToolCountMatchesTheRegistry`：散文对表格。

第二层的 claim 列表是显式的，所以一句关于子集的真话（“那 4 个 LSP 工具”）不会误判。

### 一个从来不是工具的名字

`memory` 曾经出现在 README 的 System Overview 里。后来那张图被换掉了，它却还留在 TUI 的 housekeeping 白名单里：

```go
{"todo": true, "memory": true}
```

而 `memory` 从来不在任何注册表里。

查下去发现它确实不是一个工具：`agent/memory.go` 实现了一个 `HTTPMemoryClient`，但**没有任何东西构造它**；`Agent.Memory` 除了自己的声明之外从未被赋值；recall 是 agent 层的一步（`MemoryModeAuto`），没有调用方开启它。

结论写进了 roadmap：它是一个**等待调用者的能力**，不是一个等待被写出来的工具。

### 一个照着自己说明做就坏掉的示例

`config.example.json` 第一行是 “Copy to config.json”。

照做之后它加载不了。原因很具体：`agents` 块里有一个 `$comment`，而 `agents` 在 Go 里解码成一个 **map**，于是这条注记被当成一个条目读进去：

```
cannot unmarshal string into Go struct field Config.agents.$comment of type config.AgentOverride
```

而真正的伤害在后面：`loadFile` 把这个错误打到 stderr，两个调用方都把它理解为“没有配置文件”。于是照着说明操作的用户，**静默地丢掉了整份配置**——五个 provider、`pricing`、`sandbox`、`notify`、`budget` 全没了，程序安静地跑在内置默认值上。

这个 bug 一直存在，且不可见，因为**没有任何测试读过这个模板**。（issue #229）

修法选择了改加载器，而不是改示例文件。另一个方案（把 `agents.$comment` 挪到 struct 层）改动更小，但它只修了一个文件，没有修那条约定——用户照抄示例、然后在自己 `agents` 旁边加一条注记，还是会丢掉整份配置。

于是加载器现在在**任意深度**丢弃以 `$` 开头的对象键。四个 map 位置分别是 `agents`、`pricing.prices`、MCP server 的 `env` 和 `headers`。遍历时用 `json.RawMessage` 保留原值，所以宽于 float64 的数字、以及 `json.Marshal` 写出来的 `\u003cPROJECT_ROOT\u003e` 这类转义，都能原样存活。

`config/shipped_example_test.go` 里的四个测试守住它：模板复制到重定向的 `HOME` 后能通过 `LoadConfig()` 加载、stderr 为空、并且拿到文件自己的值；`$comment` 出现在 `agents`、`prices`、`sandbox` 和 MCP server 的两个 map 里都被忽略；遍历在比任何现有 section 都深的文档上仍是递归的；`AddAllowedPath` 做的原始往返会保留用户的注记且保持可加载。

mutation 也做了：什么都不剥、以及只剥顶层，都会让这些测试失败；第一种还会逐字复现原来的那个报错。

### 文档是 agent 的输入，不只是人的

普通项目里，文档漂移只误导人；在 coding agent 项目里，它**直接改变行为**。

`AGENTS.md`、工具 schema、MCP 的 tool list、配置示例，都是模型会读的东西。一个写了但不存在的能力（`memory`），会被模型当成可调用的工具；一个加载不了的示例，会让用户在不自知的情况下跑在默认配置上；一句“25 个工具”如果和注册表不一致，人核对时就会被带偏。

主流实践正在把这类“关于自己的说法”变成可测试的契约：指令文件（AGENTS.md / CLAUDE.md）进版本库、docs-as-code 门禁、工具清单由注册表或 schema 生成而不是手写。方向是一致的——**能被机器读的东西，才能被机器守**。

还有一个判据，是从 `memory` 那件事里得到的：一个能力“存在”至少要有三样东西——注册表里有它、有构造点、有调用方。缺一样，它就是一个等待调用者的能力，而不是一个等待被写的工具。把这三样写下来，比在 README 里加一行更有用。

### 这些教训在别的项目里也成立

这四件事连起来看，我最大的感受是：一个项目对自己的描述，其实是它的一部分，不是附件。

因为描述会被读——被人读，也被模型读。README 说 25 个工具，模型就会按 25 个来规划；`config.example.json` 说“复制就能用”，用户就会复制，然后静默地丢掉整份配置。这些话没有一行是可执行代码，所以也没有一条测试会碰它们，于是它们成了项目里唯一可以随便漂移的部分。

最刺人的是那个 24。表格确实有 24 行，文档确实写 24 个工具，两个数对得上——对得上这件事，让人以为已经核对过了。后来发现少了一个 `web_extract_browser`，而我当时盯着那个数字，根本没看名字。

所以我现在愿意给这些话配一个读者：一条测试，一个版本门禁，或者一次真的加载。能被机器读的东西，才能被机器守。
