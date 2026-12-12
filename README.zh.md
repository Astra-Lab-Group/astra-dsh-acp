---
description: "Astra Harness 的 ACP v1 客户端。一份实现覆盖 WebSocket 与 stdio，带会话生命周期、流式更新与取消。"
kind: "package-reference"
---

# astra-dsh-acp

[English](README.md) | 中文

## 概述

Astra Harness 的 ACP v1 客户端。一份实现覆盖 WebSocket 与 stdio，带会话生命周期、流式更新与取消。

## 目录

- 为什么存在
- 用法
- 设计笔记
- 测试
- 要求

## 为什么存在

DSH 经两种传输讲 ACP。与其让每个消费方重新实现成帧、会话簿记与更新队列的微妙之处，不如由本包一次性拥有它们，无论哪种传输都暴露同一个 `AcpClient`。

## 用法

```js
import { AcpClient } from 'astra-dsh-acp';

// WebSocket
const client = await AcpClient.open(
  { kind: 'websocket', url: 'ws://localhost:8081/acp/ws' },
  { timeoutMs: 120_000 },
);

// or stdio, through a bridge binary
const client = await AcpClient.open({
  kind: 'stdio',
  options: { command: ['acpremote', 'mirror', 'ws://localhost:8081/acp/ws'] },
});

const session = await client.newSession();
const turn = await client.prompt(session.sessionId, 'hello');
console.log(turn.text, turn.stopReason);

await client.close();
```

`promptStream` 是同一调用加一个逐更新回调；`prompt` 建立在它之上并丢弃更新。

## 设计笔记

**每个会话一个读取者，永不遗弃。** SDK 的更新队列把每个值交给仍在等待的最早 promise。一个启动了 `nextUpdate()` 又放弃它的读取者——写超时的自然方式——会留下一个 promise 吃掉下一个值并把它丢掉。因为泄漏与会话同寿命，损害会累积：第二轮丢一个更新，第三轮丢两个。每一个看起来无解释的"第一轮之后智能体返回空"的 bug 都能追溯到这里。

因此每个会话恰有一个 `SessionPump`，在会话的整个生命周期里循环读取并分发给正在监听的轮次。超时作用于轮次——发送者与等待者——从不作用于读取。

**停止本身不结束轮次。** 已部署的执行者在同一 tick 里 resolve prompt 并发出最终的 `agent_message_chunk`，结果在前。因此轮次在停止之后一个宏任务才落定，已排队的更新得以送达。固定延迟会给每次调用增加死延迟；一个宏任务只需微秒。

**能力在使用前检查。** 对未宣告 `load` 的智能体调用 `loadSession` 会在本地失败，报出缺失能力的名字，而不是发出一个智能体会含糊拒绝的请求。

## 测试

`npm test` 针对进程内的脚本化智能体跑一套确定性测试。它不需要运行中的执行者，这正是重点：它覆盖的排序与多轮失败，在碰巧慢的真实智能体面前是看不见的。

`npm run probe`、`npm run probe:stdio` 与 `npm run probe:gate` 演练真实执行者——是现场冒烟测试，不是单元套件的替代品。

## 要求

Node 20+。套件编译 TypeScript 并运行产物，因此不依赖 Node 的类型剥离支持。

## 开发备注

树内开发：用仓库的标准工作流构建与测试（`pnpm run build`、`pnpm run test`）；循环流程见根 README 和 AGENTS.md。

## 模型体验

间接地，经由本客户端转发的 ACP 会话；传输与会话簿记从不进入请求。

#### KV Cache 效应

被转发的 prompt 与更新作为普通轮次落入 harness 会话，追加到前缀而不改动更早的令牌。


## 已知限制与延后工作

- **超时属于轮次** — 每会话单一读取者为会话的整个生命周期保序，所以放弃读取的调用者仍须落定轮次，而不是传输。
- **stdio 需要桥接二进制** — WebSocket 路径不需要额外进程；stdio 经 acpremote 运行。
