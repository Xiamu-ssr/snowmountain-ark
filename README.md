<div align="center">

# 雪山方舟 · Snowmountain Ark

**面向人类与 API 的 Managed Agents 中台**

把 Agent、模型、版本、Session、Sandbox、Memory、Vault 与能力市场组织成一套可运行、可观测、可替换的控制面。

![Node.js 24](https://img.shields.io/badge/Node.js-24-339933?logo=nodedotjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white)
![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=111)
![Fastify](https://img.shields.io/badge/Fastify-5-111111?logo=fastify&logoColor=white)
![Status](https://img.shields.io/badge/status-beta-7C6CFF)

[在线体验](https://sponsors-entered-solved-documentation.trycloudflare.com/ark/) · [雪山 Market](https://xiamu-ssr.github.io/snowmountain-market/) · [规范查看器](https://sponsors-entered-solved-documentation.trycloudflare.com/ark/specs)

</div>

[![雪山方舟 Agent 详情页](./docs/assets/readme/ark.jpg)](https://sponsors-entered-solved-documentation.trycloudflare.com/ark/)

## 它解决什么

雪山方舟不是聊天壳，而是 Agent 的运行中台：管理员配置模型与 Runtime，用户组合 Prompt、Skills、Tools、MCP 和子 Agent；Session 只绑定 Agent，并始终跟随 Agent 的当前版本。每轮运行留下模型、Token、工具、策略和状态事件，既可在控制台调试，也可通过数据面 API 接入业务。

| 模块 | 职责 |
| --- | --- |
| Agents | 模型、Prompt、能力组合与不可变版本历史 |
| Sessions | 持久对话、任务队列、事件流、运行时间线与 Token 统计 |
| Environments / Sandbox | 依赖镜像、普通变量、初始化脚本、Session 环境快照与命令隔离 |
| Credentials Vault | MCP OAuth/静态凭证、ENV 能力、显式引用与不可回读密文 |
| Memory | 与 Session 绑定的虚拟 Markdown 路径树，保存长期事实、偏好和研究记录 |
| 平台管理 | 租户、模型 Endpoint、模型目录、Runtime 与审计 |
| 雪山 Market | 管理员浏览独立 Git-first 的 MCP / Skill / Plugin / CLI 资产目录 |

## 运行边界

```mermaid
flowchart LR
    U["人类控制台 / 数据面 API"] --> C["控制面"]
    C --> D[("SQLite · 资源 / 队列 / 事件 / 审计")]
    C --> H["可替换 Agent Harness"]
    H --> L["LLM Provider"]
    H --> P["Policy / MCP / Vault Proxy"]
    H --> W["认证 Sandbox Worker"]
    W --> S["Session Docker Sandbox"]
    M["雪山 Market Catalog"] --> C
```

- **Ark 不是 Git-first。** Agent、版本、Session、Memory、Vault 等运行事实存储在数据库中。
- **Market 是 Git-first。** 能力声明、版本、权限与安装说明以 Git 中的 Manifest / OKF 为事实源，再构建为静态站点和 HTTP Catalog。
- **Session 不固定 Agent Version。** 版本属于 Agent；Session 绑定 Agent，并在新一轮运行时解析当前版本。
- **Environment 是内置 Tool 的执行模板。** Session 创建时固化依赖、变量、初始化脚本和 ENV Credential 引用；MCP 始终由控制面 Proxy 调用，不经过 Sandbox。
- **Vault 不是统一注入。** 模型/MCP 明文留在控制面；只有显式绑定的 ENV Credential 会临时进入 Sandbox 命令，容器内代码因此可以使用它。

## 雪山 Market

[![雪山 Market 真实首页](./docs/assets/readme/market.jpg)](https://xiamu-ssr.github.io/snowmountain-market/)

Market 固定收纳 MCP、Skill、Plugin、CLI 四类可移植资产，并把类内二级分类、标签和来源溯源分开。Ark 仅允许管理员访问 Catalog 与依赖图，也不会隐式安装第三方能力。

## 快速开始

需要 Node.js 24 与 pnpm 10；只有 Docker Sandbox 和生产拓扑要求 Docker。

```bash
pnpm install
pnpm spec:check
pnpm test
pnpm build
pnpm dev
```

- 控制台：`http://127.0.0.1:4311`
- API：`http://127.0.0.1:4310`
- 健康检查：`http://127.0.0.1:4310/health`

生产部署使用 [`deploy/docker-compose.prod.yml`](./deploy/docker-compose.prod.yml)，完整步骤见 [`deploy/README.md`](./deploy/README.md)。API 持有 Vault 主密钥但没有 Docker Socket；Worker 持有 Docker Socket，不能枚举 Vault，但会瞬时接收当前命令显式引用的 ENV Credential。

## 模型与联网搜索

管理员在“平台管理”发布 OpenAI-compatible 模型 Endpoint，用户创建 Agent 时只选择模型和 Base Agent Runtime。联网搜索默认自动选择已配置 Provider：

```bash
WEB_SEARCH_PROVIDER=auto
TAVILY_API_KEY=...
FIRECRAWL_API_KEY=... # 可选回退
```

`auto` 优先使用 Tavily 的紧凑搜索结果；Tavily 故障且配置了 Firecrawl 时自动回退。Firecrawl 的开源 MCP 仍需要云端 API Key，并非匿名无限额度。

## Spec 与知识文档

- [`spec/contracts/`](./spec/contracts/)：介于意图与代码之间、可校验的 YAML DSL；生成 Viewer 的高密度数据源。
- [`docs/index.md`](./docs/index.md)：OKF bundle 入口，包含 Google OKF、Anthropic Managed Agents / Auto Mode / Containment 读书笔记与火山方舟反向工程。
- [`spec/README.md`](./spec/README.md)：Spec Profile、Schema、语义校验和生成方式。

核心约束由 `pnpm spec:check`、API/Worker 测试与 TypeScript 类型检查共同守护。当前仍是 beta：自研 Harness、Docker Sandbox 与 SQLite 适合单机验证；多节点调度、microVM 级隔离和生产级 Memory 自动提取仍在演进。
