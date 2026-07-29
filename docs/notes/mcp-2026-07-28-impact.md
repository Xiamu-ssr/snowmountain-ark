---
type: design-note
title: MCP 2026-07-28 对雪山方舟的影响
description: 把无状态 MCP、MRTR、Tasks、Apps 与企业鉴权映射到方舟控制面。
resource: https://modelcontextprotocol.io/specification/2026-07-28/changelog
tags: [mcp, stateless, mrtr, tasks, apps, vault]
timestamp: 2026-07-29T14:00:00+08:00
---

# MCP 2026-07-28 对雪山方舟的影响

微信文章的主线与官方 changelog 基本一致，但“无限扩展”“绝对标准”“军事级安全”等是宣传措辞，不应进入架构事实。官方能够确认的是：协议移除连接级 Session 与初始化握手；每次请求携带版本、客户端能力和身份；长状态改为显式 Handle；MRTR 用重试原请求替代 Server 主动请求；Tasks、MCP Apps 与企业托管鉴权成为扩展；列表结果带缓存提示；HTTP 请求增加可供网关路由的标准 Header。

## 对现有实现的判断

雪山不再自行实现 MCP JSON-RPC、SSE 解析、版本 Header 或列表缓存，而是使用官方 `@modelcontextprotocol/client` v2。SDK 以 `auto` 模式先协商 `server/discover`：新版 Server 走 2026-07-28，无状态请求元数据、标准 Header、分页、TTL/cacheScope、Schema 校验和 MRTR 线协议都由 SDK负责；尚未升级的外部 Server 由 SDK 回退到 2025-era 协议。Ark 的 `McpProxy` 只保留 Binding、Vault Token 注入、权限、审计和 Runtime Tool Bridge。

当前 TypeScript v2 包仍是 beta，因此固定精确版本并保留验收测试；正式版发布后只升级依赖和跑协议契约，不再手工追协议字段。外部 MCP Server 的升级归服务提供方，雪山只负责自建 Server 和客户端 Adapter。

真正需要重构的是下面四层：

1. `McpGateway`：官方 SDK Client 池、Binding/Vault/Policy、订阅失效接入和 OTel trace 传播；协议编解码、协商、Header 与缓存不重复实现。
2. `Interaction Broker`：把 MRTR 的 `input_required` 映射为 Session 的等待输入状态，用户回复后以新 request id 重试原调用；不能把它伪装成普通 Tool Result。
3. `Task Broker`：把 `io.modelcontextprotocol/tasks` 的 Handle 映射到 Ark Job，支持轮询、输入更新、取消、恢复和审计。
4. `Extension Host`：MCP Apps 只允许在独立的 sandboxed iframe 渲染；凭证、Cookie、父页面 DOM 和方舟 API 默认不可见。EMA/OAuth 的 issuer、client metadata 和授权关系由 Vault 保存，Runtime 不接触 Token。

## 与 Managed Runtime 的关系

MCP 无状态化反而强化了方舟的控制面设计：业务 Session、事件、审批和长期状态属于 Ark；MCP Server 只处理带完整上下文的请求，必须跨调用保存的状态用显式 Handle 表达。OpenCode 等 Runtime 只通过 Ark 的 Tool Bridge 调用 MCP，不能自己加载用户 MCP 配置或读取 Vault。

参考：

- [MCP 2026-07-28 Key Changes](https://modelcontextprotocol.io/specification/2026-07-28/changelog)
- [Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)
- [Multi Round-Trip Requests](https://modelcontextprotocol.io/specification/2026-07-28/basic/patterns/mrtr)
- [MCP Extensions](https://modelcontextprotocol.io/extensions/overview)
- [MCP TypeScript SDK v2：Supporting protocol revision 2026-07-28](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/migration/support-2026-07-28.md)
