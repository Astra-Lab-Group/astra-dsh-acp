# ACP over WebSocket：传输组合

状态：拟议
范围：WebSocket 监听器放在哪里、如何驱动 ACP app、暴露策略是什么。协议语义
不变；本文只认领 `serve.ts` 当初刻意搁置的那一半——socket 半边。

## 为什么存在这件事

ACP 的原生形态是本地的：编辑器拉起进程，经标准流以 ndjson 对话，`serve()`
提供的正是这一半。现在有两类调用方需要另一半——live 冒烟探针（必须驱动
一个远程形态的客户端），以及经舰队网络的远程编辑。我们自己在 `serve.ts`
的模块注释里划定了边界：socket 监听是 host 的事，不是协议的事。本文就是
把这件"host 的事"认领下来。

## 决定

- **`serveWs()` 放在本包内，与 `serve()` 并列。** 帧知识（SDK `Stream` 上的
  ndjson）、连接生命周期规则、现成的客户端拨号器（`transport.ts`）都已在
  这里；另立一个包只会把它们再导出一遍。protocol host 不动——它仍是控制
  面，永远看不到字节。
- **每个连接一个 app。** 监听器接受 WebSocket，按**消息级**适配为 SDK
  `Stream`——每帧一条 JSON-RPC 消息，这正是 SDK 自己的 ws 惯例；stdio 保持
  ndjson 行。同样的消息、各走原生信封，不产生编解码分叉；连接以对每个
  socket `createServer()` 并 `app.connect(stream)` 建立。每个连接拥有自己的 app 实例；
  其背后的 harness（会话、agent、审批）共享，与两个 stdio 进程共享后端
  完全一样。
- **打包形态是一条默认禁用的 bundle 行。** 该行（`acp-ws`）在 profile 以
  `{ host, port, token }` 启用时启动监听。网络面向的监听器按定义就是网络
  面向，因此遵循与消息适配器相同的规则：profile 不问，就不开。
- **暴露默认只绑 loopback。** `host` 默认 `127.0.0.1`。非 loopback 绑定要
  求非空 `token`；客户端以请求头携带，监听器在 ACP 握手之前拒绝不匹配。
  这与访问门同一策略家族——校验凭据存在性，会话级授权仍归 bridge 与 host。
- **stdio 保持默认且不变。** `serve()` 与 launcher 行原样不动；`serveWs()`
  是增量能力，不修改任何上游包。

## 为什么不选别的方案

- **不进 protocol host。** host 拥有会话与回合语义；字节传输是 app 外壳。
  隔离在外意味着 host 不依赖 socket 也能测试。
- **不立独立传输包。** 只有本包掌握帧格式与 `Stream` 适配；拆包会为同一条
  线格式制造第二个所有者。
- **不改上游引擎。** 本组合直接消费官方 SDK（已是依赖）；加监听器不需要
  fork 任何 `@deepseek-ai` 包。

## 探针

live 探针（随实现提交于 `probes/`）驱动两种模式：stdio 拉起 profile 并
接管道；ws 在临时 loopback 端口起 `serveWs()`，用现成客户端拨号器连接，
各跑一个真实回合。

## 验收标准

- stdio 行为不变；既有 acp 套件全绿。
- ws：经 loopback 监听跑通一个真实回合；非 loopback 绑定无 token 时在
  握手前被拒；bundle 行默认禁用。
- 探针覆盖两种模式，干净检出即可运行。
