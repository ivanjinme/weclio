# Wanda Roadmap (TODO)

English | [简体中文](./TODO.zh-CN.md) · [README](../README.md) · [Product Philosophy](./PHILOSOPHY.md) · [Completed Milestones](./DONE.md)

Building on Wanda's stable single-user AI Bot hub, multi-backend native local agent architecture (`agy`, `pi`, `codex`, `claude`, and independent multi-bot process isolation), Paseo shared-brain integration, and headless core (`wanda/core`), this document tracks upcoming evolution items. Completed milestones are archived in [docs/DONE.md](./DONE.md).

Design principle: keep open-source Wanda a clean, blazing-fast, controllable personal AI brain core; rely on native local agent CLIs underneath to reuse native Skills, MCP, permissions, and multi-agent capabilities; keep the gateway lightweight with zero LLM SDK dependencies, leaving external ecosystems (third-party channels, hosted cloud offerings, community skill catalogs) to separate projects.

With the core architecture now settled, Wanda is in a focused maintenance phase: existing modules (all four backends, Paseo integration, multi-bot/profile & service management, self-evolving skills, and existing slash commands including `/queue`, `/btw`, `/bg`, `/retry`, and `/cron`) remain supported with bug fixes as needed, while active development stays strictly scoped to lightweight core-engine improvements below.

## 1. Active Core Engine Improvements

- [ ] Long-term memory topic clarity & budget governance
  - Improve `memory/<topic>.md` index summary clarity (encouraging clear project names and common aliases in line-one headings) so models find relevant topics with fewer misses.
  - When `MEMORY.md` approaches its 16 KiB limit, strengthen core budget-governance and offloading mechanics to move project blocks into `memory/<topic>.md` while pruning stale entries.
- [ ] CJK history recall & time-range browsing
  - While staying strictly vector-free, add a lightweight CJK substring fallback when FTS5 lexical search yields zero or sparse hits, improving recall for unsegmented Chinese terms, abbreviations, and mixed Chinese/English queries.
  - Make time-range browsing smoother (e.g., reviewing what was discussed yesterday or last week without crafting keywords).
- [ ] Higher signal-to-noise `/review` proposals
  - Tighten automatic review thresholds against trivial small-talk proposals to reduce low-value memory suggestions.
- [ ] Multi-process shared-directory concurrency hygiene
  - Harden lock hygiene and concurrent read/write safety across `history/` (JSONL + SQLite WAL) and `MEMORY.md` when multiple local processes or `wanda/core` channels share the same data directory simultaneously.

## 2. Long-Term Backlog (Unscheduled)

Not actively scheduled; kept for future consideration if clear real-world demand emerges:

- [ ] Local cross-bot messaging & heterogeneous task delegation (Relay / Mailbox)
  - Use a lightweight protected envelope protocol to route messages, delegate tasks, and return receipts across local bots so bots bound to different agents and models collaborate by specialty (strictly local multi-bot—no cross-host remote node networking), enforcing hop limits, bounded timeouts, `untrusted` tainting, and zero privilege bypass.
- [ ] Cross-bot shared resource queueing
  - Lightweight exclusive resource declarations for Wanda-scheduled collaborative tasks (e.g., local Chrome CDP browser, shared knowledge subdirectories, or specific files)—explicitly not an OS-level global file lock.
- [ ] Controlled external event trigger entry (Event / Webhook Trigger)
  - Local event entry (`wanda trigger` CLI, loopback HTTP webhook, or Unix socket) with trusted sender allowlists, isolated per-event sessions, read-only default with no silent egress, `untrusted` tainting, and never exposed directly to the public internet (any public webhook relay would live in a separate external service).

## 3. Non-Goals (Design Boundaries)

To preserve Wanda's lightweight, blazing-fast, controllable, zero-bloat single-user core, the following are explicitly out of scope:

- Knowledge-vault skill marketplace & built-in catalog installer: core provides generic primitives and `~/.wanda/shared/skills/`; community catalogs and distribution belong in separate external projects.
- Engine-level durable task & follow-up state machine (Durable Tasks): everyday follow-ups belong in personal knowledge Markdown + skills + scheduled jobs.
- Standalone observability dashboard & metrics store (e.g., `/stats`): keep redacted structured logs and existing state files clean, and ask the AI directly to analyze logs whenever needed.
- In-process plugin framework: avoid heavy runtime plugin architectures; third-party messaging channels extend via the headless `wanda/core` SDK in separate repositories.
- Built-in web/external admin UIs & multi-user collaboration boards: focused on single-user Telegram private chat + Paseo/ACP entry points.
- Visual workflow / DAG orchestration engines: keep any future multi-bot collaboration peer-to-peer and rely on native underlying agent capabilities.
- Built-in embedding/rerank vector search for the knowledge vault: keep the zero-dependency lexical search core and let the LLM issue separate synonym or bilingual follow-up queries.
- Heavy system diagnostics, cross-process disconnect watchdogs & built-in backup/migration frameworks: rely on `~/.wanda` plain-text simplicity and `wanda status --all`; handle occasional backups or migrations directly in a session.
- Inbound voice transcription & optional voice replies: native mobile dictation is already fast and accurate; no extra ASR/TTS pipeline in the bot.
- Generic LLM API gateway, silent mid-session failover & per-job cross-backend scheduling: zero LLM SDK dependencies, no OAuth/API proxying, and no silent cross-engine mid-session fallback; multi-model choice comes from per-bot native CLI bindings plus optional bot-level same-provider `CRON_MODEL` / `CRON_EFFORT`.
- Automated Telegram ↔ Paseo cross-client session handoff: both clients share the same brain while staying decoupled; summarize a handoff prompt manually when switching devices.
