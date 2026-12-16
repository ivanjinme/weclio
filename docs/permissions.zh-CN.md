# Wanda 权限策略与审批指南

[English](./permissions.md) | 简体中文 · [返回 README](../README.zh-CN.md) · [使用边界指南](./usage-guide.zh-CN.md) · [详细参考手册](./reference.zh-CN.md)

## 选择一种模式

用 `/mode` 切换，随时用 `/status` 查看生效模式，无需先启动会话。已保存的偏好优先于后端的初始设置（`PI_APPROVAL_MODE`、`CLAUDE_APPROVAL_MODE` 或 `CODEX_APPROVAL_MODE`，初始值均为 `default`）。

| 模式 | 安全读取和已挂载的只读 Brain 工具 | 普通编辑、命令、Brain 写入和外部 MCP | 高危操作 |
| --- | --- | --- | --- |
| `default` 默认护栏 | 放行 | 放行 | 每次单独确认 |
| `auto` 全权限 | 放行 | 放行 | 放行，包括破坏性操作 |
| `plan` 只读 | 放行 | 直接拒绝，不弹卡 | 直接拒绝，不弹卡 |

上表仅适用于后端提供的工具。`auto` 仍保留协议和身份校验。日常改代码用 `default` 就够了，不必开全权限。切换模式会让待处理审批失效，卡片只提供本次决定。

## 从旧版升级

- 请从 `.env` 删除 `PERMISSION_POLICY=strict`。该设置已失效，`default` 下普通编辑、命令和 MCP 调用会自动放行，高危操作仍需确认。如需只读，请切换到 `/mode plan`。
- 旧配置和会话偏好中的 `accept-edits` 自动按 `default` 处理，无需手动修改状态文件。
- Cron 的 `auto` 现在代表全权限。请用 `/cron show <id>` 逐项检查旧任务，并为当前后端重新批准。已有的 `full` 审批仍然有效。

## 文件系统与后端边界

Claude 和 Codex 按规范路径检查写入目标，允许范围为当前工作目录、`KNOWLEDGE_ROOT` 和 `ALLOWED_CWD_ROOTS`。已有目标必须是普通文件。普通目录的上级路径和指向范围内的软链可以使用；悬空软链、经软链再回退上级的路径和越界写入不会静默放行。读取可超出上述目录，但仍检查敏感目标和受保护状态路径。命令内部的所有间接访问无法逐一检查。

- agy 检查 ACP 转发的路径和命令字符串，不解析实际文件系统。`plan` 下禁止抓取网页和联网搜索。交互时只会自动选择唯一的单次允许选项。遇到不支持的原生模式时，先切回 `default` 并核实；修复失败则阻止继续提交。
- Pi 用零依赖扩展逐次检查工具调用，包括嵌套调用。未显式配置策略时，Pi 和 agy 均不把文件访问限定在 Wanda 的根目录内。

### 受限 Pi 会话

仅禁用 Shell（`WANDA_DISABLE_SHELL=true`）时保留原有 Pi 配置与资源发现。配置工具或 MCP 白名单、文件访问限制或 `disableUntrustedExtensions` 后，会话使用独立的临时配置目录，只复制大小受限、无软链且仅有一个硬链接的普通文件 `auth.json` 和 `models.json`，不回写更改。将 `PI_CODING_AGENT_DIR` 显式设为空串可跳过复制。

`disableUntrustedExtensions` 关闭扩展、技能、模板和上下文文件的自动发现，并忽略项目配置。宿主仍可通过 `createSessionClient` 的 `piExtensions` 传入经审计的扩展绝对路径，扩展工具仍受能力策略约束。持久会话可加载显式指定的技能目录。Wanda 在接纳会话前核验扩展、策略和实际工具清单；切换模式（包括 `auto`）不能恢复被禁用的工具。

启用 `filesystem.enforceRoots: true` 时，须在 `allowedRoots` 中指定至少一个绝对路径。Pi 原生文件工具将关闭。允许 `wanda-fs` 后，可限量读取 UTF-8 文本、原子写入、精确替换、列目录及按字面量搜索。相对路径从会话工作目录起算。禁止访问链接、敏感文件和受保护状态；`deniedPaths` 隐藏整个子树，`readOnlyPaths` 禁止写入。`plan` 会话及未获 `auto` 批准的无人值守任务不能通过 `wanda-fs` 写入。

这些限制作用于工具，不提供操作系统沙箱。隔离文件访问时还须禁用 Shell 和动态发现，并限制扩展及 MCP 服务器。空的 `allowedMcpServers` 禁用全部 MCP。显式配置服务器列表时，只有 `allowedTools` 包含 `mcp__` 条目才会进一步限制 MCP 工具。加入白名单不会安装工具。

## Pi 扩展工具

未配置能力策略时，在 `default` 下，`web_search`、`fetch_content`、`get_search_content` 等普通 Pi 扩展工具无需确认。Wanda 检查顶层命令和路径参数，包括列表中的每一项。路径按潜在写入目标检查，搜索词、网址和正文不会被当作 Shell 命令。

敏感命令或路径、无法明确判断或超出检查上限的输入、删除工具、文件工具别名、仿冒原生工具的名称、未带前缀的 Brain 工具名和无法核实的 MCP 身份都需要单次确认。工具名格式无效时直接拒绝，不弹卡。`plan` 和无人值守的隔离任务仅放行安全读取，其余调用直接拒绝；隔离任务使用 `auto` 时仍全部放行。

## Claude Code 的审批边界

除 `plan` 外，Claude 使用原生 `default`，通过标准输入输出将已知工具请求交给 Wanda。无效调用、未挂载工具、外部 MCP、子 Agent 和后台执行工具不可用。`plan` 只开放 `Read`、`Glob`、`Grep` 和已挂载的只读 Brain 工具。进入或离开只读模式需要在空闲时重启并恢复会话。

## Codex 的审批边界

Codex 检查补丁源路径、移动目标和命令工作目录。`default` 下删除补丁需单次确认。若补丁索引因容量限制淘汰了目标信息，卡片会提示无法核实修改目标；已知无效或重复消费的关联直接拒绝。`plan` 启用断网只读沙箱，仅放行经验证的读取、列目录和搜索命令，不能有未知动作、敏感路径或输出重定向。外部 MCP 和交互表单均拒绝。`auto` 使用原生 `never`，意外收到的审批请求仍需通过协议校验。

## `default` 的高危红线

### 1. 破坏性删除与毁数据

- 删除类工具（`kind === "delete"`、`delete_file` 等）
- `rm` 带 `-r`、`-f`、`--recursive`、`--force`（含 `/bin/rm`、`-rfv`、`command rm`、`env rm`、`env -S`、复合语句与命令替换中的调用）
- `rmdir`、`shred`、`unlink`、`truncate`、`mkfs*`、`dd if=`、`diskutil erase*`、`find ... -delete`

### 2. 凭据与密钥的读取或写入

- 无论文件工具读／写还是 shell 命令访问均拦截：`.env` 与 `.env.*`（放行 `.env.example`、`.env.sample`、`.env.template`）、`.ssh/`、`.aws/`、`.gnupg/`、`.kube/`、`auth.json`、`mcp-auth.json`、`.netrc`、`.npmrc`、`.pypirc`、`id_rsa`、`id_ed25519`、`id_ecdsa`、`credentials`、`*.pem`、`*.key`、`*.p12`、`*.pfx`
- macOS 钥匙串读取：`security find-generic-password`、`security find-internet-password`

### 3. Bot 核心文件、状态目录与系统配置直写

- 读取允许（例如 `cat BOT.md`、`cat /etc/hosts`、`cat schedules.json`、甚至 `cat /etc/hosts > hosts-copy` 等只读导出均放行），仅拦截写入、修改、重定向覆盖或移动删除：
  - `BOT.md`、直接文件写 `MEMORY.md`（走 `wanda-brain` 的 `memory_write` MCP 在 `default` 下自动放行）
  - Wanda 状态目录与状态文件：`state/`、`pi-sessions/`、`schedules.json`、`state.json`、`restart-guard.json`、`cron-*.json`、`review-*.json`、`skill-*.json`
  - 系统与 Shell 启动配置：`/etc/`、`/private/etc/`、`.zshrc`、`.zprofile`、`.zshenv`、`.bashrc`、`.bash_profile`、`.profile`

### 4. 系统提权、关机与管道盲跑脚本

- `sudo`、`doas`、`su`、`launchctl`、`systemctl`、`service`、`shutdown`、`reboot`、`halt`、`poweroff`
- 通过管道（`|`、`|&`，含跨换行与注释）送入 `sh`、`bash`、`zsh`、`dash`、`ksh`、`eval` 执行的命令

### 5. 无法确定安全性的请求

MCP 身份冲突、缺少文件目标或命令、复杂 shell 语法、超出解析预算的请求都不会静默放行。Wanda 也会检查 `-c` 或 `-lc` 传入的嵌套 shell 脚本。畸形请求可能被直接拒绝。普通 Git、构建、测试命令及常规管道和通配符本身不要求确认。

## 连续三次拒绝

四个后端都会在连续三次明确人工拒绝后停止当前回合。手动允许、新输入、切模式或换会话会清零。静默放行、超时和撤回既不计次也不清零。后台任务独立计数，不会中止前台回合。

## 特殊任务

所有隔离任务都会在发送提示词前核实实际模式。后端无法确认目标模式时，任务直接失败。

- `/btw` 固定为 `plan`。`/bg` 使用当前客户端，继承对话模式，审批卡上标明后台任务编号。
- Cron 不弹交互审批卡。agy 和 Pi 省略模式时默认为 `full`（包括手动运行）；Claude 和 Codex 默认为 `plan`，只有确认当前定义后才允许 `full`。所有后端的 `auto` 也代表全权限，升级后必须按后端重新确认。已有 `full` 审批不变。
- 新建或变更的任务必须确认后才能自动运行。用 `/cron show <id>` 检查全权风险和投递目标。缺少必要批准的手动运行及旧版非全权模式均使用 `plan`。预检脚本独立于工具权限执行。

这些护栏不是操作系统沙箱。受信任的扩展、脚本和 MCP 服务仍能使用本机账户权限。应用技能提案、复盘变更和确认定时任务定义仍需分别把关。
