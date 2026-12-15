# AGENTS.md（中文参考版）

> 本文为 [AGENTS.md](./AGENTS.md) 的中文对照版，方便人工阅读与修改；Agent 运行时以英文版 `AGENTS.md` 为准。

用于 Wanda 本身开发的仓库工程宪章（区别于用户个人知识库中的 `<KNOWLEDGE_ROOT>/AGENTS.md`）。

## 1. 北极星与定位

Wanda 是一个运行在个人 Mac 或个人 VPS 上的本地优先 Personal AI Bot 枢纽。它的唯一目的是为超级个体打造一个持久、完全归用户所有的个人 AI 大脑，同时让所有个人数据资产都以干净的本地文件形式牢牢掌握在用户自己手里。

绝不要把 Wanda 设计成企业级平台、多租户服务或团队协作套件。每一项设计、功能和重构决策都必须服务于三个目标：

1. 极致简洁（Radically Simple）：范围极度克制，只做真正必要的事。每一个新增模块、存储、配置项或抽象层，都必须先证明为什么现有原语不够用。
2. 极快速度（Blazing Fast）：优化热路径、启动延迟、检索召回速度和空闲功耗。避免空闲轮询循环、全表内存拷贝、多余的 RPC 往返以及阻塞事件循环。
3. 极其易用（Effortlessly Intuitive）：以自然对话为先。尽量减少配置、语法和仪式感，让日常使用显得直接而符合直觉。

## 2. 核心资产支柱与日常交互

只在能够随着多年个人使用不断复利积累的地方投入复杂度预算：

- 长期记忆：`USER.md`、`BOT.md`、`MEMORY.md`、纯 Markdown 的 `memory/<topic>.md` 搭配精简的按需索引、写入前的轻量备份，以及定期反熵增 `/review`。
- 自进化技能：以提案先行的方式创建或更新、带可读 diff 的人工审批、不依赖 Git 的快照回滚、使用遥测，以及只读的 `/skills audit`。
- 对话历史搜索与检索：以纯文本按月归档的 JSONL 作为持久事实源，搭配可随时重建的 SQLite FTS5 WAL 索引，实现毫秒级召回与上游决策追溯。
- 个人知识库（`KNOWLEDGE_ROOT`）：零依赖原生原语（`overview`、`search`、`links`、`health`、`capture`）、零 token 快速／多模态 `/note` 捕捉，以及在不强加目录结构的前提下尊重知识库自身的 `AGENTS.md`。
- 低摩擦交互：Telegram（Bot Mode，负责移动端聊天、话题、提醒通知、一键确认卡片、轻量文本提醒，以及只读的 `/inbox` 待处理分流）+ Paseo（Agent Mode，负责桌面端专注深度工作），底层共享同一个本地大脑。
- 克制的定时调度：将零工具的纯文本提醒与隔离运行的 Cron 任务区分开来；支持零成本 `preflight` 过滤，以及可选的 Bot 级同 provider 模型／思考强度覆盖（`CRON_MODEL` / `CRON_EFFORT`），不做单任务跨后端调度。

## 3. 极简多 Bot 协作

Wanda 采用重型、独立的 Bot 模型：每个 Bot 都是一个独立的操作系统进程，拥有各自的记忆、历史、技能、凭据和运行环境。保持团队规模小而精干，绝不要只为了拆分上下文就拉起几十个薄 Bot。

Bot 之间的协作必须严格保持点对点和极简：

- 不要 Chief／中心调度总管 Bot。
- 不要群聊编排、广播总线或重型 workflow／DAG 引擎。
- 仅保留三种协作模式（详见 `docs/multi-bot-philosophy.md`）：
  1. 委派与交接（Delegation & Handoff）：通过显式、自包含的 brief 进行 1 对 1（或 1 对 N）任务执行或阶段交接。
  2. 顾问评审（Advisor Review）：1 对 1 指导或第二意见；默认只读，所有权留在发起方。
  3. 委员会（Committee）：1 对 N 并行独立的只读分析（通常是 2 个不同模型或专长的同行 Bot），由发起方 Bot 综合收敛。
- 协作边界：只传递显式组装的 brief 和回执；绝不共享私有凭据、合并运行时，或绕过目标 Bot 自身的权限与白名单。显式区分执行与只读评审，优先采用异步完成通知而非轮询，强制执行跳数上限（hop limits）与有界超时，用 `untrusted` 污染标记标明来源，并让共享独占资源（例如本地 Chrome CDP）的排队机制保持轻量和协作式。

## 4. 明确的非目标与防膨胀闸门

设计上明确排除在范围之外：

- 企业级多租户、RBAC、审计合规套件或团队协作看板。
- 自定义 Web／桌面 UI，或大杂烩式的多平台聊天适配器。
- 内嵌 LLM SDK、OAuth／API 代理网关，或会话中途静默跨后端故障转移。
- 向量数据库、embedding／rerank RAG 流水线，或内置 ASR／TTS 流水线。
- Telegram <-> Paseo 之间的自动跨端会话接力，或单任务跨后端调度。

在新增任何功能、文件、存储或选项之前，先过三关：

1. 跑在个人 Mac／VPS 上的单个用户真的需要这个吗？
2. 现有原语、原生 agent CLI 或普通工作区文件能不能直接解决？
3. 它会不会新增 `.env` 配置项、状态文件或用户操作仪式感？默认倾向于不加。

## 5. Personal-Bot 威胁模型与安全宪章

假设运行环境是个人电脑或 VPS 上的单个受信任 OS 用户。同 UID 的本地恶意进程不在防御范围内（它本身就已经控制了用户的机器和密钥）。

始终保留：

- 防 Prompt Injection 与误操作边界：`src/sensitive-paths.ts`、规范路径围栏（`within(realpath, allowedRoots)`）、在修改 skills／cron／review 或执行破坏性／含糊 shell 命令前的人工审批（遇到复杂嵌套 shell 语法时 fail-closed），以及出站边界的密钥脱敏。
- 并发与崩溃卫生：原子写文件（`0600`）、带 PID 识别的陈旧锁自动回收（绝不在崩溃后永久把锁砖化），以及用于并发访问的 SQLite WAL。
- 透明的本地诊断：在脱敏密钥和 token 的前提下，向主人展示真实的报错和脚本 `stderr`。

明令禁止：

- 同 UID 微秒级目录链 TOCTOU 体操、写后逐字节重读校验，或对用户可编辑文件（`USER.md`、`BOT.md`、笔记）一刀切执行 `nlink === 1` 拒绝。
- 阻塞事件循环的自旋锁（`Atomics.wait`），或在遇到不确定错误时刻意不解锁、导致无法恢复的锁。
- 手工 64 位 SHA-256 摘要公证仪式、每次读取时对整库重算加密哈希，或在 lint／告警规则调整时触发 `state_invalid` 导致整库变砖。改用一键确认卡片、短 ID，以及写入前的轻量 `baseHash` 冲突检查。
- 对主人隐藏本地堆栈跟踪、服务报错或 preflight 的 `stderr`。

## 6. 架构、性能与代码纪律

- 三层拆分：底层是原生本地 agent CLI（`agy` / `claude` / `codex` / `pi`），中间是 Wanda 个人枢纽，顶层是 Telegram 和 Paseo。绝不重复造 agent 循环或工具运行时。
- 最小依赖：严格保持最小化的运行时依赖（`grammy`、`zod`，以及 Node.js >=24 内置能力，如 `node:sqlite`、`node:util` `parseArgs`、`Intl.Segmenter`）。未经明确批准，绝不新增生产依赖。
- 严格分层：
  - `src/core/` 禁止从 `backend/`、`bridge/`、`telegram/` 或 `commands/` 导入。
  - 后端专属怪癖与特性（例如 `agy` 双通道切换、后台任务追踪、卡住自动续跑）必须严格留在 `src/backend/<name>/` 内部，绝不能泄漏进会话编排层。
  - 复用共享原语（安全文件系统、进程／RPC 传输、隔离运行器、Cron 调度器、统一历史查询、知识库遍历器）；绝不要在业务功能模块内部再造第二套 CLI 客户端、调度器或 IO 层。
- 纯文本资产主权：持久化的用户资产始终保持人类可读（Markdown、JSONL、JSON）。SQLite 严格只是从纯文本事实源派生的可重建缓存。
- 热路径纪律：仅在存在活跃任务时启动后台定时器、空闲即停；Telegram 交互卡片尽可能 1 次 RPC 发完；仅在出站／归档边界统一脱敏一次；直接清理死代码和未使用的能力标志位，而不是保留历史兼容壳子。

## 7. 仓库、验证与国际化规范

- 代码、注释、提交信息和主文档使用英文撰写。
- 修改面向用户的行为时，保持双语文档（`*.md` 和 `*.zh-CN.md`）以及 `src/i18n.ts` 同步更新。
- `site/changelog/` 与 `site/zh-CN/changelog/` 保持精简（每版 2–4 条面向用户的要点，内部工程细节留给 `docs/DONE.md`）；同一小版本系列的补丁发布直接合并进当前次版本条目（如 `v2.5.0 – v2.5.2`），不单独起块；除非用户明确要求，不回改更早的已归档版本条目。
- 开发和测试期间绝不触碰真实的 `~/.wanda` 目录或运行中的用户服务。
- 完成任何修改前，运行 `pnpm typecheck`、`pnpm test` 和 `pnpm build`（快速迭代期间可使用定向命令 `node --import tsx --test <file>`）。

## 8. 延伸阅读

在相关领域工作时按需阅读，而不是把内容重复塞进本文件：

- 产品哲学：`docs/PHILOSOPHY.zh-CN.md`
- 路线图与非目标：`docs/TODO.zh-CN.md`
- 多 Bot 设计与协作模式：`docs/multi-bot-philosophy.md`
- 记忆架构：`docs/memory-architecture.md`
- 权限与安全模型：`docs/permissions.md`
- Paseo 集成：`docs/paseo.md`
- CLI 与配置参考：`docs/reference.md`
