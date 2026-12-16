# Wanda Permission Policy & Approval Guide

English | [简体中文](./permissions.zh-CN.md) · [Back to README](../README.md) · [Usage Guide](./usage-guide.md) · [Detailed Reference](./reference.md)

## Choose one mode

Use `/mode` to switch and `/status` to check the effective mode, even before a session starts. A saved preference takes precedence over the backend's initial setting (`PI_APPROVAL_MODE`, `CLAUDE_APPROVAL_MODE` or `CODEX_APPROVAL_MODE`, all initially `default`).

| Mode | Safe reads and mounted read-only Brain tools | Ordinary edits, commands, Brain writes and external MCP | High-risk actions |
| --- | --- | --- | --- |
| `default` | Allow | Allow | Ask once per call |
| `auto` | Allow | Allow | Allow, including destructive operations |
| `plan` | Allow | Deny without a card | Deny without a card |

The table applies to tools the backend exposes. Protocol and identity checks still apply in `auto`. Use `default` for everyday work; you do not need full access to edit code. Switching modes expires outstanding approvals. Approval cards offer only one-time decisions, not persistent grants.

## Upgrading from earlier versions

- Remove `PERMISSION_POLICY=strict` from `.env`. It no longer prompts for ordinary edits, commands or MCP calls in `default`. High-risk actions still require confirmation. Choose `/mode plan` for read-only work.
- The old `accept-edits` setting and saved session preferences map to `default`. No manual state editing is needed.
- Cron `auto` now grants full access. Review each existing job with `/cron show <id>` and approve it again for the current backend. Existing `full` approvals remain valid.

## Filesystem and backend boundaries

Claude and Codex check canonical write targets against the working directory, `KNOWLEDGE_ROOT` and `ALLOWED_CWD_ROOTS`. Existing targets must be regular files. Normal parent navigation and in-scope links work; dangling links, ambiguous link/parent traversal and escapes do not qualify for silent approval. Reads may reach outside those roots, but sensitive and protected state targets are checked. These checks cannot inspect every indirect access inside a command.

- agy checks the paths and commands forwarded over ACP, not the resolved filesystem. In `plan`, it blocks web fetches and web searches. Only a unique one-time allow option can be selected automatically in interactive use. An unsupported native mode is reset to `default` and verified; a failed reset blocks further prompts.
- Pi checks each tool call, including nested calls, through a dependency-free extension. Without an explicit policy, neither Pi nor agy restricts file access to Wanda roots.

### Restricted Pi sessions

Disabling only the shell (`WANDA_DISABLE_SHELL=true`) preserves the normal Pi profile and resource discovery. Tool or MCP allowlists, filesystem restrictions and `disableUntrustedExtensions` use a temporary private profile. Only bounded, regular, single-link `auth.json` and `models.json` files are copied; changes are not written back. Set `PI_CODING_AGENT_DIR` to an empty string to skip copying.

`disableUntrustedExtensions` disables extension, skill, template and context discovery and ignores project settings. Hosts can still provide audited absolute `piExtensions` paths to `createSessionClient`; their tools remain subject to policy. Persistent sessions can load explicitly supplied skill directories. Wanda verifies the extension, policy and exposed tools before accepting the session; changing modes, including to `auto`, cannot grant excluded tools.

With `filesystem.enforceRoots: true`, specify nonempty absolute `allowedRoots`. Pi's native file tools are disabled. Allow `wanda-fs` for bounded UTF-8 reads, atomic writes, exact edits, directory listings and literal searches. Relative paths start at the session working directory. Links, sensitive files and protected state are blocked; `deniedPaths` hides whole subtrees and `readOnlyPaths` prevents writes. Plan sessions and unattended tasks without approved `auto` access cannot write via `wanda-fs`.

These are tool boundaries, not an OS sandbox. For file isolation also disable shell and dynamic discovery and restrict extensions and MCP servers. An empty `allowedMcpServers` disables MCP. With an explicit server list, `allowedTools` only narrows MCP access if it includes an `mcp__` entry. Allowlisting a tool does not install it.

## Pi extension tools

Without a capability policy, in `default`, ordinary Pi extensions such as `web_search`, `fetch_content` and `get_search_content` run without a prompt. Wanda checks top-level command and path arguments, including lists. It treats paths as potential write targets, but does not interpret search terms, URLs or body text as shell commands.

Sensitive commands or paths, ambiguous or oversized inputs, delete tools, file-tool aliases, spoofed native names, bare Brain names and unverified MCP identities require one-time approval. Invalid tool identifiers are denied without a card. In `plan` and unattended isolated tasks, only safe reads pass without a card; other calls are blocked unless the mode is `auto`.

## Claude Code approval boundaries

Claude uses native `default` outside `plan` and routes known tool requests to Wanda over stdio. Invalid calls, unmounted tools, external MCP, subagents and background execution tools stay unavailable. In `plan`, only `Read`, `Glob`, `Grep` and mounted read-only Brain tools are exposed. Crossing the plan boundary requires an idle restart and resume.

## Codex approval boundaries

Codex checks patch sources, move destinations and shell working directories. Deletions require confirmation in `default`. If the bounded patch index evicts metadata, the card warns that targets are unverified. Known invalid or reused associations are denied. In `plan`, Codex uses a read-only sandbox with networking off. Only verified shell reads, listings and searches without unknown actions, sensitive paths or output redirection qualify. External MCP and interactive forms are denied. `auto` uses native `never`; unexpected approval requests still undergo protocol checks.

## High-risk actions in `default`

### 1. Destructive Deletes & Data Wipes

- Delete tools (`kind === "delete"`, `delete_file`, etc.)
- `rm` with `-r`, `-f`, `--recursive`, or `--force` (including absolute paths, combined flags like `-rfv`, `command`/`env`/`env -S` wrappers, compound statements, and command substitutions)
- `rmdir`, `shred`, `unlink`, `truncate`, `mkfs*`, `dd if=`, `diskutil erase*`, `find ... -delete`

### 2. Credential & Secret Reads or Writes

- Flagged for both file tools and shell commands: `.env` and `.env.*` (exempting `.env.example`, `.env.sample`, `.env.template`), `.ssh/`, `.aws/`, `.gnupg/`, `.kube/`, `auth.json`, `mcp-auth.json`, `.netrc`, `.npmrc`, `.pypirc`, `id_rsa`, `id_ed25519`, `id_ecdsa`, `credentials`, `*.pem`, `*.key`, `*.p12`, `*.pfx`
- macOS Keychain lookups: `security find-generic-password`, `security find-internet-password`

### 3. Direct Writes to Bot Core Files, State, and System Config

- Plain reads are allowed (`cat BOT.md`, `cat /etc/hosts`, `cat schedules.json`, even `cat /etc/hosts > hosts-copy`); writes, edits, output redirections, moves, and deletes are gated:
  - `BOT.md` and direct file edits to `MEMORY.md` (cooperative `wanda-brain` `memory_write` MCP is allowed in `default`)
  - Wanda state paths: `state/`, `pi-sessions/`, `schedules.json`, `state.json`, `restart-guard.json`, `cron-*.json`, `review-*.json`, `skill-*.json`
  - System & shell startup files: `/etc/`, `/private/etc/`, `.zshrc`, `.zprofile`, `.zshenv`, `.bashrc`, `.bash_profile`, `.profile`

### 4. Privilege Escalation, Power Control & Piped Shell Execution

- `sudo`, `doas`, `su`, `launchctl`, `systemctl`, `service`, `shutdown`, `reboot`, `halt`, `poweroff`
- Commands piped (`|`, `|&`, including across newlines/comments) into `sh`, `bash`, `zsh`, `dash`, `ksh`, or `eval`

### 5. Ambiguous requests

Conflicting MCP identities, missing file targets or commands, complex shell syntax and over-budget parsing are not silently approved. Wanda also checks nested shell scripts passed with `-c` or `-lc`. Malformed requests may be rejected outright. Ordinary Git, build and test commands, normal pipes and globs do not require confirmation by themselves.

## Three consecutive denials

Three explicit denials stop the current turn on all four backends. A manual allow, new input, mode switch or new session resets the streak. Silent approvals, timeouts and withdrawals neither count nor reset it. A background job has its own counter and cannot cancel the foreground turn.

## Special tasks

Each isolated task verifies its actual mode before sending the prompt. If the backend cannot confirm the requested mode, the task fails.

- `/btw` always uses `plan`. `/bg` runs on the current client and inherits the chat's mode. Its cards are labeled with the task ID.
- Cron never asks for interactive approval. agy and Pi default to `full` (including manual runs); Claude and Codex default to `plan` and require confirmation of the current definition for `full`. On every backend, `auto` also grants full access and requires fresh backend-specific approval after upgrading. Existing `full` approvals are unchanged.
- New or changed definitions cannot run automatically before confirmation. Use `/cron show <id>` to review the full-access warning and destination. Manual runs without a required approval use `plan`, as do legacy non-full modes. Preflight scripts run separately from tool permissions.

These are guardrails, not an OS sandbox. Trusted extensions, scripts and MCP servers can act with your OS account's permissions. Separate confirmations for applying skill proposals, review changes and schedule definitions still matter.
