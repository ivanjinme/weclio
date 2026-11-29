
## System Architecture


```text

       Desktop (Electron)                Web (Browser)
                │                             │
                └─────────────┬───────────────┘
                              │ HTTP ↓ / SSE ↑
                              │
    ┌─────────────────────────┼────────────────────────┐
    │ Runtime Environment     │                        │
    │ (Local / VM /Sandbox)   ▼                        │
    │                ┌───────────────────────────┐     │
    │                │ Agent Service             │     │
    │                │                           │     │
    │                │ ├── HTTP API / SSE         │     │
    │                │ └── Pi SDK (in-process)    │     │
    │                │     ├── AgentSessions      │     │
    │                │     ├── Extensions         │     │
    │                │     └── Tools              │     │
    │                │         (read/write/edit/  │     │
    │                │          bash)            │     │
    │                └───────────────────────────┘     │
    └──────────────────────────────────────────────────┘

Deployment (future direction — only Local ships today; Remote and Scale are on the way):
  Local  → Agent Service on user's machine
  Remote → Dedicated VM / container / sandbox per user
  Scale  → Multiple isolated runtime environments, each with its own Agent Service
```

- Desktop 与 Web 都只是 UI：连接已选定的 Agent Service，走 HTTP/SSE，不加载 Pi SDK，不另起运行时，也没有进程内捷径或代理。Desktop 用 `weclio://app` 加载 Vite 静态构建，因此没有 UI 服务进程，页面也不经 loopback HTTP 提供。
- UI 不猜测默认地址，也不自动发现 Service。宿主可以启动自己的 Service，但不会自动发现或接管其他实例。宿主须明确提供地址与凭据，缺失则报错；Desktop 通过受限 IPC 提供。AgentRuntime 由 Agent Service 进程创建并持有，不是 UI 进程或框架热更新里的单例。
- Pi 拥有 agent 执行、会话持久化与树语义、模型上下文构造；不要重新实现。
- Agent Service 只跑标准 Node.js。宿主可管理自己启动的 Service，但同一产物也可独立运行。
- 同一份 Pi 数据同一时刻只允许一个 Agent Service 写入。

## Cloud Deployment — Credential Boundary (planned, mandatory)

云端 Remote / Scale 部署继续采用 Agent in Sandbox：Agent Service 与 Pi SDK 在用户独立的 Runtime Environment 内运行。模型凭证由沙箱外部的 Cloud Gateway 管理，不改变 Pi 的 Agent 执行机制。

```text
  User Sandbox (untrusted)              Trusted Cloud Environment
  ┌───────────────────────┐            ┌──────────────────────────┐
  │ Agent Service / Pi SDK│── Model ──►│ Cloud Gateway            │
  │ models.json           │   request  │ ├── Auth / authorization │
  │ Gateway endpoint      │◄─ Response─│ └── Provider key injection│
  └───────────────────────┘            └───────────┬──────────────┘
                                                   │ Trusted secret store
                                                   │ Authenticated request
                                                   ▼
                                            Model Provider API
```

- **Provider API Key never enters the Sandbox.** 平台持有的真实模型供应商 API Key 仅保存在沙箱外部的可信凭证存储中；不得通过 `models.json`、`auth.json`、环境变量、镜像、挂载文件或其他方式交给 Agent Runtime。
- **Inject at the Gateway, not into the Sandbox.** Pi 将模型请求发送至 Cloud Gateway；Gateway 校验租户身份及模型访问权限后，在服务端为发往模型供应商的请求动态附加真实 API Key，并将响应（包括流式响应）返回 Pi。不得向沙箱返回供应商凭证，包括响应头、错误信息和调试日志。
- 沙箱内的模型配置仅包含网关地址、模型标识及必要的非秘密配置。若需要网关访问凭证，使用独立的、短期、可撤销且绑定租户/运行实例与权限范围的凭证；不得将其视为对沙箱内部保密的秘密。Gateway 必须在沙箱外强制执行授权及用量限制。
- Cloud Gateway 仅代理获准的模型服务，不提供可携带供应商凭证的任意目标转发；平台凭证与使用权限由可信侧管理。
- 验收要求：即使用户能够读取沙箱内全部文件、环境变量、进程可访问数据及导出沙箱内容，也不能获得平台持有的真实模型供应商 API Key。

此节为未来云端部署的架构约束，尚未实现；不改变当前 Local 部署的凭证配置方式。

## Current Code Entrypoints

| Concern | Start here |
| --- | --- |
| Runtime lifecycle, commands, fork, compaction | `lib/rpc-manager.ts` |
| Persisted-session queries, timeline, lineage | `lib/session-reader.ts` |
| Browser run state, reconnect, branch navigation | `hooks/useAgentSession.ts` |
| Streaming assembly / tool-call adaptation | `lib/streaming-message.ts`, `lib/normalize.ts` |
| Tool selection | `lib/tool-presets.ts` |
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
