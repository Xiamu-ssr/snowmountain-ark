# Session 数据面 API：产品如何接入雪山方舟

## 边界

雪山方舟是 Agent 中台，不替代产品自己的用户、会话列表、计费或 UI。产品服务端保存自己的 `conversation_id → session_id` 映射，通过 API Key 调用方舟；浏览器和 App 不直接持有方舟 API Key。

## 最小接入流程

1. 产品服务端按一次产品对话创建或复用一个 Session：`POST /api/v1/sessions`。
2. 用户输入以事件发送：`POST /api/v1/sessions/{session_id}/events`。
3. 默认得到 `202 session.event.accepted`，其中有 `job_id` 和当前 `event_cursor`。
4. 产品通过 SSE `GET /api/v1/sessions/{session_id}/events/stream?after={cursor}` 接收输出；断线后使用最后确认的 `sequence` 恢复。
5. 只需要短任务同步调用时，可传 `response_mode: "sync"`，HTTP 响应直接包含本轮完整事件。

## 输入

```json
{
  "events": [
    {
      "id": "evt-product-001",
      "type": "user.message",
      "content": [
        { "type": "text", "text": "分析贵州茅台并给出证据" }
      ]
    }
  ],
  "response_mode": "async"
}
```

`events[]` 是可扩展信封。当前版本只接受文本 `user.message`；后续图片、文件和结构化业务事件可增加新的 content part，而不用更换 URL。

## 异步受理输出

```json
{
  "object": "session.event.accepted",
  "session_id": "session-stock-research",
  "job_id": "job-...",
  "status": "queued",
  "accepted_event_ids": ["evt-product-001"],
  "event_cursor": 188
}
```

这不是 Agent 最终答案，只表示输入已进入持久队列。最终结果来自事件流。

## 输出事件

产品通常只渲染以下事件：

- `assistant.message`：给终端用户展示的文本。
- `session.status`：queued、running、idle、failed、stopped。
- `runtime.error`：错误证据；`data.recoverable=true` 表示 Agent loop 仍在继续。

调试或运营后台还可消费：

- `assistant.thinking`
- `tool.call` / `tool.result`
- `mcp.call` / `mcp.result`
- `runtime.model.request.started` / `runtime.model.request.completed`
- `runtime.compaction`

所有输出都有单调递增的 `sequence`。产品只需保存最后消费的 sequence；重连时传给 `after`，不必复制整个 Agent 上下文。

## Session 与产品对话的关系

推荐“一段产品对话对应一个方舟 Session”。同一 Session 内 Interaction 串行执行，并共享 Workspace、短期上下文、绑定 Memory 和 Agent 当前版本。新产品对话应创建新 Session；不要让所有终端用户共用一个固定 Session。

API Key 继承租户边界，只能访问同租户的 Agent、Environment、Memory 与 Session。Vault 明文不会出现在数据面 API 中。
