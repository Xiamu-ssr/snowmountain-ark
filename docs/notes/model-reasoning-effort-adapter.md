# 模型 Reasoning Effort Adapter

雪山方舟把 `reasoning_effort` 视为模型能力，不视为跨模型固定枚举。

- ZenMux Endpoint 只发布 `deepseek/deepseek-v4-flash`、`anthropic/claude-opus-4.6`、`moonshotai/kimi-k3`。
- 每个目录项声明 `reasoningEfforts` 与 `defaultReasoningEffort`；Agent 创建、升级时保存已经校验的具体值。
- Harness、compact 和子 Agent 请求统一透传 `reasoning_effort`，并把 reasoning tokens/内容投影到 Session 事件。
- 不为这一层单独引入 LiteLLM 代理。ZenMux 已提供 OpenAI-compatible 参数归一化；额外代理会增加内存、故障面和重复配置。未来接入不能归一化的 Provider 时，再在 Model Adapter 内做窄映射。

当前能力矩阵：

| 模型 | 可选值 | 默认值 |
| --- | --- | --- |
| DeepSeek V4 Flash | `high`, `max` | `high` |
| Claude Opus 4.6 | `low`, `medium`, `high`, `max` | `high` |
| Kimi K3 | `low`, `high`, `max` | `max` |

参考：ZenMux Chat Completions / Reasoning 文档、Anthropic Claude Opus 4.6 effort 文档、Moonshot Kimi K3 Preserved Thinking 文档。
