# Wanda Roadmap (TODO)

English | [简体中文](./TODO.zh-CN.md) · [README](../README.md) · [Product Philosophy](./PHILOSOPHY.md) · [Completed Milestones](./DONE.md)

Building on Wanda's stable single-user AI Bot hub, multi-backend native local agent architecture (`agy`, `pi`, `codex`, `claude`, and independent multi-bot process isolation), and headless core (`wanda/core`), this document tracks upcoming evolution items. Completed milestones are archived in [docs/DONE.md](./DONE.md).

Design principle: keep open-source Wanda a clean, blazing-fast, controllable personal AI brain core; rely on native local agent CLIs underneath to reuse native Skills, MCP, permissions, and multi-agent capabilities; keep the gateway lightweight with zero LLM SDK dependencies, leaving external ecosystems (third-party channels, hosted cloud offerings, community skill catalogs) to separate projects.

Items below are organized by current focus and module rather than fixed P0/P1/P2 priority tiers.

## 1. End-to-End Performance & Benchmark Guardrails

Profile and optimize key hot paths for both low latency and minimal Mac/VPS idle power draw:

- [ ] History archive & SQLite FTS5 hot-path optimization
  - Reduce per-operation overhead in `src/bridge/memory/history-db.ts` (reopening connections, repeating schema checks, full directory stats) via lightweight connection reuse and shorter lock hold times.
  - Switch normal incremental appends to byte-offset tail syncing instead of dropping and replaying an entire monthly JSONL file on growth.
- [ ] Cron scheduler idle wakeups & disk IO
  - Avoid synchronous `schedules.json` / `cron-state.json` reads and preflight path validation every 15 seconds in `src/bridge/cron/scheduler.ts`; add mtime-based caching and schedule wakeups to the next due slot so idle/empty schedules approach zero polling.
- [ ] First-turn context assembly & prompt budget trimming
  - Add lightweight mtime caching for `BOT.md`, `shared/USER.md`, `MEMORY.md`, topic index, skill index, and active bots roster to reduce synchronous disk reads on new sessions.
  - Trim verbose or repetitive built-in instructions in `src/bridge/session/instructions.ts` while preserving clear boundaries, reducing first-turn token overhead and improving prompt cache stability.
- [ ] Knowledge vault scan & search speedups
  - Optimize `src/bridge/knowledge/search.ts`, `health.ts`, and `fs.ts` on vaults with thousands of notes by eliminating redundant path checks and duplicate full-file redaction passes to lower latency and peak memory.
- [ ] Streaming responsiveness & Telegram interaction latency
  - Refine first-token feedback (ACK-to-preview handoff), cut redundant or overly frequent `editMessageText` RPCs, and reduce output queue jitter across concurrent topics.
- [ ] Startup speed, backend cold starts & long-running memory hygiene
  - Optimize lazy loading during `wanda` CLI and bot startup, and track subprocess start, idle hibernation, and on-demand wake latency across all four backends to keep long-running multi-bot memory steady.
- [ ] Hot-path performance baselines & first-turn budget guardrails
  - Maintain lightweight, reproducible local benchmarks (idle wakeups, history search, large-vault scans, first-turn assembly) alongside first-turn prompt byte-budget tests to prevent regressions.

## 2. Core Module Improvements

With the overall architecture settled, continue refining the core personal-brain pillars:

### Session Management

- [ ] Readable `/sessions` list & keyword search resume
  - Build compact session summaries from the first and last archived turns for each `sessionId` in the `history` SQLite cache, and support `/sessions <keyword>` filtering and quick resume without adding new private state files.
- [ ] Session edge-case resilience
  - Continue tightening reconnect recovery, idle hibernation/wake transitions, topic isolation, and `/queue`, `/btw`, `/bg`, `/compact`, and `/retry` edge cases.

### Long-Term Memory & Conversation History

- [ ] Topic memory usability & budget governance
  - Improve `memory/<topic>.md` index summary clarity (encouraging clear project names and common aliases in line-one headings) so models find relevant topics with fewer misses.
  - When `MEMORY.md` approaches its 16 KiB limit, support one-tap slimming/offloading reviews that propose moving project blocks into `memory/<topic>.md` while pruning stale entries.
- [ ] CJK history recall & time-range browsing
  - While staying strictly vector-free, add a lightweight CJK substring fallback when FTS5 lexical search yields zero or sparse hits, improving recall for unsegmented Chinese terms, abbreviations, and mixed Chinese/English queries.
  - Make time-range browsing smoother (e.g., reviewing what was discussed yesterday or last week without crafting keywords).

### Core Knowledge Vault

- [ ] Multimodal quick capture (`/note` & `knowledge_capture`)
  - Preserve the zero-token capture path while accepting Telegram images, PDFs, and common attachments, storing them under the inbox `assets/` subdirectory and writing a linked Markdown note card with source metadata.
- [ ] Lightweight undo safety net for batch vault cleanup
  - When `<KNOWLEDGE_ROOT>` is a Git repository, offer lightweight pre-cleanup snapshot reminders or quick restore hooks before large renames or inbox triage, with zero intrusion on non-Git vaults.
- [ ] Inbox filtering & real-world Obsidian compatibility
  - Enhance `knowledge_overview` and `knowledge_search` with tag and recent-mtime filtering to make periodic inbox triage effortless.
  - Continue refining `knowledge_links` and `knowledge_health` compatibility with `[[note|alias]]`, `[[note#heading]]`, frontmatter `aliases`, and attachment paths to keep false-positive broken links near zero on large vaults.

### Review & Cron (Including Lightweight Reminders)

- [ ] Zero-friction channel for lightweight reminders
  - Distinguish plain-text scheduled reminders (no tool calls, no agent startup, zero external side effects—just delivering reminder text on time) from isolated Cron jobs with execution privileges.
  - Generate a one-tap confirmation card from natural conversation (showing fire time, timezone, delivery target, and reminder text) so lightweight reminders take effect with a single tap.
  - Keep existing security boundaries intact: any scheduled job involving agent execution, tool calls, or `preflight` scripts still requires explicit `/cron show` inspection and human confirmation bound to the backend and resolved preflight target.
- [ ] Higher signal-to-noise `/review` proposals & easier approval
  - Tighten automatic review thresholds against trivial small-talk proposals, and surface the source conversation timestamp and brief original snippet directly on approval cards to reduce review fatigue.
- [ ] Cron dry-run testing & clearer status diagnostics
  - Add `/cron test <id>` to run only the `preflight` script and verify stdout and skip behavior without launching an agent.
  - Display the latest run outcome and redacted failure reason from `cron-state.json` more clearly in `/cron show <id>`.

### Self-Evolving Skills

- [ ] Smooth post-approval refresh & three-layer audit diagnostics
  - Attach a one-tap `/new` refresh action to skill-approval confirmation receipts so updated skills take effect without being forgotten.
  - Continue improving proposal diff readability and in-place revision quality, and strengthen `/skills audit` diagnostics for overlapping descriptions and high-friction skills across `bot > shared > knowledge`.

### Shared-Brain Multi-Client Concurrency

- [ ] Concurrent multi-client hardening & external-edit awareness
  - Add multi-process concurrency stress tests and lock-hygiene checks across `history/` (JSONL + SQLite WAL), `MEMORY.md`, and `skills/` when Telegram, Paseo, and `wanda/core` channels share the same `~/.wanda/` directory simultaneously.
  - Improve live session visibility in `/status`, `/memory`, and `/skills` after another client edits `BOT.md`, `MEMORY.md`, or skills on disk.

## 3. Telegram & Overall UX Polish

- [ ] Unified "Needs Attention" inbox (`/inbox` & `wanda inbox`)
  - Aggregate items awaiting user action into a single lightweight read-only entry point (defaulting to the current bot across topics, with an optional read-only cross-bot summary view): pending approvals (memory, skills, Cron, permissions), unanswered questions, blocked sessions needing re-login or intervention, failed tasks awaiting decisions, and unread async deliverables.
  - Link each item back to its original bot, topic, and context with mark-handled, snooze, and jump-back support—without building a custom UI or pretending expired permission prompts remain valid after restarts.
- [ ] Friendlier copy & actionable error messages
  - Audit `src/i18n/messages.ts` and backend/policy errors to remove cryptic internal jargon and stiff phrasing; ensure common failures (expired auth, blocked permissions, path boundaries, session switches, unavailable models, invalid Cron config) state the cause and clear next step.
- [ ] Smoother high-frequency commands & mobile ergonomics
  - Refine output hierarchy and button layouts across `/status`, `/model`, `/mode`, `/cwd`, `/skills`, `/review`, `/cron`, `/history`, and `/sessions` to cut visual noise and command round trips.
  - Keep polishing mobile long-reply chunking, adaptive table fallbacks, and approval/question card state feedback and expiry notices.
- [ ] First-10-minutes open-source onboarding & troubleshooting
  - Have `wanda init` generate clean, editable starter skeletons for `BOT.md` and `shared/USER.md` with zero runtime bloat.
  - Improve `wanda doctor`, `wanda bot`, and `wanda paseo sync` guidance and diagnostic output so missing dependencies, path issues, or service problems are obvious and quick to fix.

## 4. Multi-Bot Collaboration & Shared Resource Queueing

- [ ] Local cross-bot messaging & heterogeneous task delegation (Relay / Mailbox)
  - Use a lightweight protected envelope protocol to route messages, delegate tasks, and return receipts across local bots so bots bound to different agents and models collaborate by specialty (strictly local multi-bot—no cross-host remote node networking).
  - Collaboration safety boundaries: enforce hop limits (anti-loop) and bounded timeouts, unified provenance framing with anti-spoofing escaping and `untrusted` tainting, and zero privilege bypass (the target bot's own permissions and allowlists always apply).
  - Phased ergonomics: ship basic directed delegation and receipt round trips first; add parallel fan-out/fan-in barriers, automatic fallback receipts when a sub-bot forgets to report back, and cascading cancellation along the delegation chain as real usage warrants.
- [ ] Cross-bot shared resource queueing
  - Lightweight exclusive resource declarations for Wanda-scheduled collaborative tasks (e.g., local Chrome CDP browser, shared knowledge subdirectories, or specific files)—explicitly not an OS-level global file lock.
  - Automatically queues conflicting tasks, displays the current holder to the user, and resumes queued work in order once the holder completes or cancels.

## 5. Backlog (Unscheduled)

- [ ] Controlled external event trigger entry (Event / Webhook Trigger)
  - Local event entry (`wanda trigger` CLI, loopback HTTP webhook, or Unix socket) with trusted sender allowlists, isolated per-event sessions, read-only default with no silent egress, `untrusted` tainting, and never exposed to the public internet.

## 6. Non-Goals (Design Boundaries)

To preserve Wanda's lightweight, blazing-fast, controllable, zero-bloat single-user core, the following are explicitly out of scope:

- Knowledge-vault skill marketplace & built-in catalog installer: core provides generic primitives and `~/.wanda/shared/skills/`; community catalogs and distribution belong in separate external projects.
- Engine-level durable task & follow-up state machine (Durable Tasks): everyday follow-ups belong in personal knowledge Markdown + skills + lightweight reminders; runtime items awaiting approval or intervention belong in `/inbox`.
- Standalone observability dashboard & metrics store (e.g., `/stats`): keep redacted structured logs and existing state files clean, and ask the AI directly to analyze logs whenever needed.
- In-process plugin framework: avoid heavy runtime plugin architectures; third-party messaging channels extend via the headless `wanda/core` SDK in separate repositories.
- Built-in web/external admin UIs & multi-user collaboration boards: focused on single-user Telegram private chat + Paseo/ACP entry points.
- Visual workflow / DAG orchestration engines: keep multi-bot collaboration peer-to-peer and rely on native underlying agent capabilities.
- Built-in embedding/rerank vector search for the knowledge vault: keep the zero-dependency lexical search core and let the LLM issue separate synonym or bilingual follow-up queries.
- Heavy system diagnostics, cross-process disconnect watchdogs & built-in backup/migration frameworks: rely on `~/.wanda` plain-text simplicity and `wanda status --all`; handle occasional backups or migrations directly in a session.
- Inbound voice transcription & optional voice replies: native mobile dictation is already fast and accurate; no extra ASR/TTS pipeline in the bot.
- Generic LLM API gateway, silent mid-session failover & per-job cross-backend scheduling: zero LLM SDK dependencies, no OAuth/API proxying, and no silent cross-engine mid-session fallback; multi-model choice comes from per-bot native CLI bindings plus optional bot-level same-provider `CRON_MODEL` / `CRON_EFFORT`.
- Automated Telegram ↔ Paseo cross-client session handoff: both clients share the same brain while staying decoupled; summarize a handoff prompt manually when switching devices.
