# ACP 适配器运行于 Protocol Host 之上

状态：已实现
范围：`astra-dsh-acp` 如何经 Protocol Host 向编辑器提供服务。本包保持双端
形态（client 驱动远端 agent，server 作为被驱动的 agent）；本文覆盖 server
的 `Host` 缝与宿主相接处（`dsh-host.ts`）。

## 基线

按下述顺序判定；冲突时靠前者获胜：

1. ACP 协议规范——能力边界基准，不是任何实现；
2. 宿主能力需求（DSH 编排者必须向编辑器暴露什么）；
3. 星座蓝图（对端发现、身份）；
4. Hermes 网关（会话清扫与平台适配器的参考）；
5. DSH 官方 ACP 包，仅作参考。

## 平面

`server.ts` 的 `Host` 缝是协议与宿主唯一的相接处：能力是数据、会话 id 由
server 铸造、`prompt` 在回合终态 resolve。

- **控制面**——创建、提示、取消、关闭、删除：经注入的 Protocol Host 路由
  （`protocolHost`，结构化声明；本包不导入任何宿主代码）。
- **数据面**——ACP update 流（消息块、思考块、工具调用）：从宿主原生的
  事件面投影。

出站 `AcpClient` 不触碰 Host：它驱动的是其他 agent，没有可映射的东西。

## 控制面

`dsh-host.ts` 是翻译器，不是所有者。会话映射与回合机制住在 Protocol Host，
桥不持有 agent 句柄：

| 职责 | 机制 |
|:--|:--|
| 会话创建 | `host.ensureSession({ protocol: 'acp', externalId: sessionId }, undefined, { sessionId, cwd, agentOptions })`——调用方选定的 id 走逐次载荷，ACP 会话 id 与 harness 会话 id 因此相等 |
| 回合执行 | `host.prompt` 在回合终态 resolve；stop reason 由结果的 `state` 映射 |
| 取消 | `host.cancel`，由 `session/cancel` 方法与 prompt 的 abort 信号共同触发 |
| 关闭 | `host.closeSession`——拆卸（排空子代、flush 日志、dispose agent）归 Host 后端 |
| 删除 | 已映射的 id 走 `host.deleteSession`，之后补一次直接持久化删除——Host 从未映射的 id（由其他控制面创建的会话）因此仍可删除，幂等性落在持久化删除 |
| 恢复与列举 | 直接对持久化校验（存在、非子代理、cwd 匹配）；resume 随后经 `ensureSession` 记录自身，映射因此仍归 Host 独有 |

## 回合结算

回合终止于 Host 四态中的恰好一个，每态对应一个线协议结果：

- `completed` → `end_turn`；`cancelled` → `cancelled`；`max_tokens` →
  `max_tokens`；
- `failed` → 携带结果 `errorMessage` 的 JSON-RPC 错误——宿主自己的失败详情，
  绝不是一个看起来正常的 stop reason；
- 无法识别的状态 → `end_turn`，保守默认。

一条 prompt 可以携带多个文本块与资源链接；它们按线序摊平成 Host 承载的
单条文本消息，以空行连接。图像、音频与内嵌上下文块被拒绝——不做任何 Host
会拒绝的声明。即使回合期间已经完成，客户端取消仍把该 prompt 结算为
`cancelled`。

## 流式

update 走在宿主原生事件面上，Host 有意不承载该面。桥为它正在提示的会话
投影 `assistant/message`、`tool/call` 与 `tool/result` 事件，用准入后首个
`turn/start` 做回合关联，把转换串到一条有序尾巴上，慢的投影因此无法让后
来的 update 越过先前的，并在 stop reason 返回前排空该尾巴——`session/
prompt` resolve 时客户端已看到每个块。投递失败在投影处就地收敛：发送
update 时回合的历史早已提交。

## Host 契约

两项 Host 契约决定支撑本设计：

- **`ensureSession(key, firstPrompt?, createOptions?)`**——ACP 的
  `session/new` 携带逐会话的 `cwd`，创建载荷因此不能只住在注册期的工厂里：
  显式的 `createOptions` 参数为那一次创建覆盖工厂，调用方选定的会话 id 随
  之入内。
- **`TurnResult.errorMessage`**——`failed` 回合必须带着 harness 的消息到达
  编辑器，结果因此携带它。

## 能力诚实

`HostCapabilities` 从数据声明。load/resume/list/fork/delete 是真实的宿主
持久化能力，prompt 能力反映 Host 接受的输入。没有任何声明是 Host 会拒绝
的。

`session/delete` 是唯一取决于被组合的运行时、而非协议本身的成员：发行版
随附可删除的持久化面，更早的组合则没有。`DshHost` 结构性探测该面，只在
操作存在时声明——发行版可以自由组合本包从未见过的宿主。

`deleteSession` 先走 `closeSession` 流程拆卸活跃会话（排空子代、flush 日志、
dispose agent），之后才移除持久化工件，删除因此不可能与写句柄竞争。宿主
未持有的会话直接交给持久化删除，幂等性落在那里。

## 存储政策

会话映射存放在 Protocol Host（自有持久存储，带 `lastActiveAt` 活跃追踪）；
本包不保留第二份。桥在本地跟踪的是逐编辑器连接的状态，不是映射：它记下
本连接服务的会话 id 集合，用于把这些会话从 `session/list` 中排除、并拒绝
线协议从未开启的 prompt。它随连接消亡，正如它命名的那些会话。

映射之外，任务与会话记录住在宿主持久化。保留与清扫随未来的会话清扫器
决定（见 `protocol-host.md`），不在本文。

## 非目标（v1）

- 文件系统方法（`fs/read_text_file`、`fs/write_text_file`）——推迟到有客
  户端需要时；期间不做声明。
- 选模型之外的面向终端的模式。
- 出站变更：client 半边已是舰队的 ACP 客户端。

## 验收标准

- DshHost 的每条 create/prompt/cancel/close/delete 路径都经 Host 路由；
  （protocol, externalId）映射在任何地方都没有第二份。
- 能力声明只声明运行时面真正提供的东西；`session/delete` 取决于探测到的
  持久化面，而非构建。
- update 在 stop reason 返回前排空，且只有该 prompt 自己的回合产生 update。
- 编辑器驱动的 prompt 会推进 Host 存储中的 `lastActiveAt`。
- 没挂 Host 插件的 profile 起不来这座桥：`protocolHost` 是注入项，组合门
  在出现任何映射之前就拒绝。
