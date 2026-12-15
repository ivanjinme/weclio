# AGENTS.md

Repository engineering charter for developing Wanda itself (distinct from a user's `<KNOWLEDGE_ROOT>/AGENTS.md`).

## 1. North Star & Positioning

Wanda is a local-first Personal AI Bot hub running on one person's Mac or personal VPS. Its sole purpose is to give a super-individual a durable, user-owned personal AI brain while keeping all personal data assets as clean local files under their full control.

Never design Wanda as an enterprise platform, multi-tenant service, or team collaboration suite. Every design, feature, and refactor decision must serve three goals:

1. Radically Simple: Ruthlessly restrained in scope. Build only what truly matters. Every new module, store, config knob, or abstraction must justify why existing primitives are not enough.
2. Blazing Fast: Optimize hot paths, startup latency, search recall, and idle power. Avoid idle polling loops, full-table memory copies, redundant RPC round trips, and event-loop blocking.
3. Effortlessly Intuitive: Natural conversation first. Minimize setup, syntax, and ceremony so everyday use feels immediate and obvious.

## 2. Core Asset Pillars & Daily UX

Invest complexity budget only in what compounds over years of personal use:

- Long-term memory: `USER.md`, `BOT.md`, `MEMORY.md`, plain-Markdown `memory/<topic>.md` with a compact on-demand index, pre-write lightweight backups, and periodic anti-entropy `/review`.
- Self-evolving skills: proposal-first creation/updates, human approval with readable diffs, snapshot rollback without requiring Git, usage telemetry, and read-only `/skills audit`.
- Conversation history search & recall: plain-text monthly JSONL as durable truth, paired with a rebuildable SQLite FTS5 WAL index for millisecond recall and upstream decision traceability.
- Personal knowledge base (`KNOWLEDGE_ROOT`): zero-dependency native primitives (`overview`, `search`, `links`, `health`, `capture`), zero-token quick/multimodal `/note` capture, and respect for the vault's own `AGENTS.md` without imposing a folder layout.
- Low-friction interaction: Telegram (Bot Mode for mobile chat, topics, alerts, one-tap confirmations, lightweight text reminders, and read-only `/inbox` attention triage) + Paseo (Agent Mode for focused desktop work), sharing one local brain.
- Restrained scheduling: separate zero-tool plain-text reminders from isolated Cron jobs; support zero-cost `preflight` filtering and optional bot-level same-provider model/effort overrides (`CRON_MODEL` / `CRON_EFFORT`) rather than per-job cross-backend scheduling.

## 3. Minimalist Multi-Bot Collaboration

Wanda uses heavyweight, independent bots: each bot is a separate OS process with its own memory, history, skills, credentials, and runtime environment. Keep the roster small and capable; never spawn dozens of thin bots just to split context.

Inter-bot collaboration must stay strictly peer-to-peer and simple:

- No Chief / central coordinator bot.
- No group-chat orchestration, broadcast bus, or heavy workflow/DAG engine.
- Only three collaboration patterns (see `docs/multi-bot-philosophy.md`):
  1. Delegation & Handoff: 1-to-1 (or 1-to-N) task execution or staged handoff via an explicit, self-contained brief.
  2. Advisor Review: 1-to-1 guidance or second opinion; read-only by default, ownership stays with the initiator.
  3. Committee: 1-to-N parallel, independent read-only analysis (typically 2 peers with contrasting models/specialties), synthesized by the initiating bot.
- Collaboration boundaries: pass only explicitly assembled briefs and receipts; never share private credentials, merge runtimes, or bypass the target bot's own permissions/allowlists. Distinguish execution from read-only review explicitly, prefer async completion notifications over polling, enforce hop limits and bounded timeouts, frame provenance with `untrusted` tainting, and keep shared exclusive-resource queueing (e.g., local Chrome CDP) lightweight and cooperative.

## 4. Explicit Non-Goals & Anti-Bloat Gate

Out of scope by design:

- Enterprise multi-tenancy, RBAC, audit compliance suites, or team collaboration boards.
- Custom web/desktop UIs or kitchen-sink multi-platform chat adapters.
- Embedded LLM SDKs, OAuth/API proxy gateways, or silent mid-session cross-backend failover.
- Vector databases, embedding/rerank RAG pipelines, or built-in ASR/TTS pipelines.
- Automated cross-client Telegram <-> Paseo session handoff or per-job cross-backend scheduling.

Before adding a feature, file, store, or option, check:

1. Does a single owner on a personal Mac/VPS genuinely need this?
2. Can an existing primitive, native agent CLI, or plain workspace file solve it instead?
3. Does it add new `.env` knobs, state files, or user ceremony? Default to no.

## 5. Personal-Bot Threat Model & Security Charter

Assume a single trusted OS user on a personal machine or VPS. A malicious same-UID local process is out of scope (it already controls the user's machine and keys).

Always keep:

- Prompt-injection and footgun boundaries: `src/policy/sensitive-paths.ts`, canonical path containment (`within(realpath, allowedRoots)`), human approval before mutating skills/cron/review or running destructive/ambiguous shell commands (fail-closed on complex nested shell syntax), and outbound secret redaction at boundaries.
- Concurrency and crash hygiene: atomic file writes (`0600`), PID-aware stale-lock recovery (never permanently brick a lock after a crash), and SQLite WAL for concurrent access.
- Transparent local diagnostics: show real errors and script `stderr` to the owner while redacting secrets/tokens.

Explicitly forbidden:

- Same-UID microsecond directory-chain TOCTOU gymnastics, post-write byte-by-byte re-reads, or blanket `nlink === 1` rejections on user-editable files (`USER.md`, `BOT.md`, notes).
- Event-loop blocking spin locks (`Atomics.wait`) or locks intentionally left unrecoverable on uncertain errors.
- Manual 64-character SHA-256 notary ceremonies, full-store cryptographic re-hashing on every read, or `state_invalid` bricking when lint/warning rules change. Prefer one-tap confirmation cards, short IDs, and lightweight `baseHash` conflict checks before writing.
- Suppressing local stack traces, service errors, or preflight `stderr` from the owner.

## 6. Architecture, Performance & Code Discipline

- Three-layer split: native local agent CLIs underneath (`agy` / `claude` / `codex` / `pi`), Wanda personal hub in the middle, Telegram and Paseo on top. Never duplicate agent loops or tool runtimes.
- Minimal dependencies: keep runtime dependencies strictly minimal (`grammy`, `zod`, and Node.js >=24 built-ins such as `node:sqlite`, `node:util` `parseArgs`, `Intl.Segmenter`). Never add a new production dependency without explicit approval.
- Strict layering:
  - `src/core/` must not import from `backend/`, `bridge/`, `telegram/`, or `commands/`.
  - Backend-specific quirks and features (e.g., `agy` dual-provider switching, background task tracking, stall auto-recovery) belong strictly inside `src/backend/<name>/` and must never leak into session orchestration.
  - Reuse shared primitives (safe FS, process/RPC transport, isolated runner, cron scheduler, unified history query, vault walker); never build a second CLI client, scheduler, or IO layer inside a feature module.
- Plain-text asset sovereignty: durable user assets stay human-readable (Markdown, JSONL, JSON). SQLite is strictly a rebuildable cache derived from plain-text truth.
- Hot-path discipline: start background timers only when active work exists and stop when idle; send Telegram interactive cards in 1 RPC when possible; redact once at egress/archive boundaries; remove dead code and unused capability flags instead of keeping legacy shims.

## 7. Repo, Verification & i18n Conventions

- Write code, comments, commit messages, and primary docs in English.
- When changing user-facing behavior, keep bilingual docs (`*.md` and `*.zh-CN.md`) and `src/i18n.ts` (including the catalogs in `src/i18n/`) in sync.
- In `site/changelog/` and `site/zh-CN/changelog/`, keep each release concise (2–4 user-facing bullets, leaving internal details to `docs/DONE.md`); fold patch releases into the current minor-series entry (e.g. `v2.5.0 – v2.5.2`) instead of adding standalone patch entries, and never retroactively edit older archived minor/major entries unless explicitly requested.
- Never touch the real `~/.wanda` directory or running user services during development or tests.
- Before finishing any change, run `pnpm typecheck`, `pnpm test`, and `pnpm build` (use targeted `node --import tsx --test <file>` during fast iteration).

## 8. Further Reading

Read on demand when working in these areas rather than duplicating them here:

- Product philosophy: `docs/PHILOSOPHY.md`
- Roadmap & Non-Goals: `docs/TODO.md`
- Multi-bot design & collaboration patterns: `docs/multi-bot-philosophy.md`
- Memory architecture: `docs/memory-architecture.md`
- Permissions & safety model: `docs/permissions.md`
- Paseo integration: `docs/paseo.md`
- CLI & config reference: `docs/reference.md`
