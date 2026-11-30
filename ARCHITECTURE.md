
## System Architecture Diagram

```text
     Local Client (Desktop / Web)          SaaS Client (Web)
                  │                                │
                  ├────────────────────────────────┤
                  │                                │
                  │                                │ HTTPS ↓ / SSE ↑
                  │                                ▼
                  │               ┌──────────────────────────────────┐
                  │               │ Cloud Service                    │
                  │               │ ├── Auth / Authorization         │
                  │               │ ├── Runtime Orchestration        │
                  │               │ ├── Request Routing              │
                  │               │ └── Model Proxy / Quotas / Usage │
                  │               └────────────────┬─────────────────┘
                  │                                │
                  │ HTTP ↓ / SSE ↑                 │ HTTP ↓ / SSE ↑
                  ▼                                ▼
    ┌──────────────────────────────┐ ┌──────────────────────────────┐
    │ Runtime Environment          │ │ Runtime Environment          │
    │ (Local PC)                   │ │ (Remote Sandbox)             │
    │                              │ │                              │
    │ ┌──────────────────────────┐ │ │ ┌──────────────────────────┐ │
    │ │ Agent Service            │ │ │ │ Agent Service            │ │
    │ │                          │ │ │ │                          │ │
    │ │ ├── HTTP API / SSE       │ │ │ │ ├── HTTP API / SSE       │ │
    │ │ └── Pi SDK (in-process)  │ │ │ │ └── Pi SDK (in-process)  │ │
    │ │     ├── AgentSessions    │ │ │ │     ├── AgentSessions    │ │
    │ │     ├── Extensions       │ │ │ │     ├── Extensions       │ │
    │ │     └── Tools            │ │ │ │     └── Tools            │ │
    │ │         (read/write/edit/│ │ │ │         (read/write/edit/│ │
    │ │          bash)           │ │ │ │          bash)           │ │
    │ └──────────────────────────┘ │ │ └──────────────────────────┘ │
    │                              │ │                              │
    │ Local Filesystem             │ └──────────────┬───────────────┘
    └──────────────────────────────┘                │ mount
                                                   ▼
                                          Persistent Storage



Deployment (only Local Client + Local Runtime ships today):
  Client  → Local (Desktop / Web) or SaaS (Web)
  Runtime → Local PC or Remote Sandbox (isolated per user)
  Access  → Local directly; Remote through Cloud Service
```

## Architecture Principles

### Core

- Desktop 与 Web 都只是 UI：通过 HTTP/SSE 连接 Agent Service，不加载 Pi SDK，不另起运行时，也没有进程内捷径或代理。Desktop 用 `weclio://app` 加载 Vite 静态构建，因此没有 UI 服务进程，页面也不经 loopback HTTP 提供。
- UI 不猜测默认地址，也不自动发现 Service。宿主可以启动自己的 Service，但不会自动发现或接管其他实例。宿主须明确提供地址与凭据，缺失则报错；本地 Desktop 通过受限 IPC 提供。AgentRuntime 由 Agent Service 进程创建并持有，不是 UI 进程或框架热更新里的单例。
- Pi 拥有 Agent 执行、会话持久化与树语义、模型上下文构造；不要重新实现。
- Agent Service 只跑标准 Node.js。宿主可管理自己启动的 Service，但同一产物也可独立运行。
- 同一份 Pi 数据同一时刻只允许一个 Agent Service 写入。

### Cloud(Planned)

- Cloud 是 Core 架构的扩展。Local 与 Cloud 共用同一 Agent Service；Agent Service 不感知多租户，本地部署不依赖 Cloud Service。
- Cloud Service 负责用户鉴权、租户授权、Sandbox 调度、请求路由、模型代理、配额与用量管理，不介入 Agent 执行逻辑。
- 采用 Agent in Sandbox 架构。用户运行环境与数据相互隔离，计算与持久化存储的生命周期解耦。
- Sandbox 视为非可信环境，平台主密钥及必须保密的核心逻辑不进入 Sandbox。
- 云端模型请求统一经过 Cloud Service。模型供应商 API Key 由 Cloud Service 管理，并在调用模型供应商 API 时注入，永远不进入 Sandbox。AgentRuntime 仅持有受限、可撤销的访问凭证。

## Current Code Entrypoints

| Concern | Start here |
| --- | --- |
| Agent Service HTTP / SSE | `lib/agent/service/host.ts` |
| Runtime lifecycle, commands, fork, compaction | `lib/rpc-manager.ts` |
| Persisted-session history and lineage | `lib/session-reader.ts` |
| Browser run state, reconnect, branch navigation | `hooks/useAgentSession.ts` |
| Streaming assembly / tool-call adaptation | `lib/streaming-message.ts`, `lib/normalize.ts` |
| Trajectory view | `components/trajectory/TrajectoryView.tsx`, `lib/trajectory.ts` |
| Tool selection / new-session shell fallback | `lib/rpc-manager.ts` |
| Project identity (session cwd) | `lib/session-reader.ts`, `components/SessionSidebar.tsx` |
| Project trust | `lib/project-trust.ts`, `lib/rpc-manager.ts` |
| File/resource authorization | `lib/agent/files-service.ts`, `lib/file-access.ts`, `lib/path-security.ts` |
| Browser resources / tickets | `lib/resource-client.ts`, `hooks/useResourceUrl.ts`, `lib/agent/resource-ticket.ts` |
| Referenced external files | `lib/session-file-references.ts` |
| Default workspace | `lib/default-workspace.ts` |
| Shared file drafts | `components/AppShell.tsx`, `lib/draft-store.ts`, `lib/file-draft.ts` |
| Desktop owned Service / identity | `electron/main.mjs`, `electron/local-service.mjs` |
| System Node / bundled search tools | `electron/system-node.mjs`, `electron/runtime.mjs`, `electron/toolsets.mjs` |
| Production artifact closure | `electron/service-build.mjs`, `electron/build.mjs`, `electron/builder.json` |
| Static Desktop UI protocol | `electron/protocol.mjs`, `desktop/main.tsx`, `desktop/index.html` |
| Desktop Service connection bridge | `electron/preload.cjs`, `electron/main.mjs` (`agent-service:config`) |
| Dev supervisor (Service + UI/Electron) | `electron/dev-service-ui.mjs`, `electron/dev.mjs` |
| Service ownership (one writer per profile) | `lib/agent/service/ownership.ts`, `lib/agent/service/entry.ts` |
| Update admission (owned Service gate) | `lib/agent/service/maintenance-control.ts`, `electron/service-control.mjs` |
| Desktop updates / releases | `electron/updates.mjs`, `electron/update-install.mjs`, `docs/desktop-distribution-plan.md` |
| Production Web host (managed / attach) | `bin/web-host.mjs`, `bin/weclio-web.js` |
| Browser connection bootstrap | `lib/local-web-connection.ts` |
| UI-only build admission | `bin/ui-build.js` |
