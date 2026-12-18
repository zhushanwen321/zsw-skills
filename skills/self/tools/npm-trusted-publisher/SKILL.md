---
name: npm-trusted-publisher
description: >-
  检测项目公开包并配置 npm trusted publisher（CI OIDC 发布信任）的本机 CLI。
  扫描项目可发布包与 pending changeset、对照 registry 区分已发布/新包、
  幂等执行 npm trust（GitHub Actions / GitLab CI / CircleCI）。
  触发词：trusted publisher、trusted publishing、npm trust、OIDC 发布、
  配置发布信任、检测没配 trusted 的包、批量配 trust。
  不用于：日常 npm publish 发版本身、npm token 的创建与轮换（那是 npmjs.com
  网页与 npm token 命令的事）。
---

# npm-trusted-publisher：检测并配置 npm trusted publisher

npm trusted publishing = 包与 CI workflow 之间的 OIDC 信任关系：发布由 workflow 身份
背书（短时凭据 + 自动 provenance），不再依赖长期 token。本工具把「哪些包要配、
哪些还没配、怎么配」收敛成一条本机命令；**它只做配置编排，自身零凭据读写**——
登录态、2FA、token（如 `.npmrc` 里的 `${NPM_TOKEN}` 插值）全部由 npm CLI 自身
配置链解析，本工具不读环境变量、不碰凭据文件。

## 硬约束（npm 平台规则，不可绕过）

| 约束 | 说明 |
|------|------|
| npm ≥ 11.15 | `npm trust` 命令的最低版本；`npm -v` 先确认 |
| 包必须已存在 | registry 查无此包的「新包」不能配；先完成首次发布（token 首发不受影响） |
| 登录 + 2FA | `npm trust` 需要账号登录且账号开启 2FA；GAT bypass-2FA token 不适用 |
| 2 天验证窗 | 新配置须在 2 天内完成一次成功发布（走对应 workflow + 发布线开 OIDC），否则过期只能删了重建 |
| 配置不可改 | provider 与字段一旦创建不可修改，只能 `revoke --id` 后重建 |
| 上限 10 条 | 每包最多 10 条 trusted 配置；多条 workflow 各配一条 |
| 文件名形态 | `--file` 只写 workflow 文件 basename（如 `release.yml`），带路径即错 |
| 批量节奏 | 每条创建命令间隔 2 秒（npm 官方批量建议，防限流） |
| 交互终端 | 首条创建命令可能要求 2FA（web OTP 开浏览器）；无 TTY 的环境会直接失败 |
| CI 无人值守 | 不支持——配置动作本身要求账号 2FA 交互，只在开发者本机执行 |

## Quick Reference

```bash
node ~/.agents/skills/npm-trusted-publisher/bin/npm-trusted-publisher.mjs <command> ...
```

| 命令 | 用途 |
|------|------|
| `scan [dir]` | 列出可发布包 + registry 状态 + pending changeset +（已登录时）trusted 现状；`--json` 机器可读，`--all-check` 审计全部已发布包 |
| `trust --pending [dir]` | 给「有 pending changeset 且已发布」的包配 trusted publisher（默认目标，贴合 2 天验证窗） |
| `trust --all [dir]` | 给所有已发现的可发布包配 |
| `trust <pkg>... [dir]` | 显式指定包名 |
| `list <pkg>... / --pending / --all` | 查看现有配置 |
| `revoke <pkg> --id <id>` | 撤销一条配置（id 来自 list） |

trust 目标选项：`--provider github|gitlab|circleci`（默认 github）、`--repo owner/repo`、
`--file wf.yml`（可多次）、`--env <name>`、`--dry-run`、`--allow-stage-publish`；
gitlab 需 `--project group/proj`；circleci 需 `--org-id --project-id
--pipeline-definition-id --vcs-origin [--context-id]`。

自动推导（github 缺省链）：仓库 = `--repo` > 根 package.json `repository` > `git remote
get-url origin`；workflow = 扫 `.github/workflows/` 内容含 publish 命令的文件，恰一个自动
选用，多个列出让用户挑。

## 典型流程

### A. 新包（registry 还没有）

1. 先用现有发布线完成**首次发布**（token 路径，trusted publisher 尚不存在，不影响）
2. `scan`：该包从「registry 未发布」变为「published」
3. `trust --pending` 或 `trust <pkg>` 配置
4. **2 天内**再发一版（走目标 workflow，发布线已开 OIDC）→ 验证通过，配置长期生效

### B. 存量包批量补配

```bash
scan <项目根>              # 看全貌：pending、未配置的
trust --pending <项目根> --dry-run   # 预演将执行的命令
trust --pending <项目根>   # 实配；首条过 2FA 时网页勾「跳过 2FA 5 分钟」批量免 OTP
```

配完后的收尾（网页操作，工具不做）：包 Settings → Publishing access →
Require two-factor authentication and disallow tokens，然后考虑撤掉旧的发布 token。

### C. 审计与撤销

```bash
scan <项目根> --all-check --json   # 全部已发布包的 trusted 现状
list <pkg>                         # 查某包配置（拿 id）
revoke <pkg> --id <id>             # 撤销（配置改字段只能删了重建）
```

## AI 调用指引

- 顺序固定：**先 scan 后 trust**——scan 的输出决定 trust 的目标与参数，不要跳过检测直接配。
- 需要写操作（`trust` 非 dry-run / `revoke`）时：先确认 npm 已登录（scan 输出里看「npm 登录」行）；
  未登录让用户在**交互终端**跑 `npm login`，agent 不得代替。
- 2FA 的 web OTP 需要开浏览器：优先让用户在自己的终端跑 `trust` 实配命令；agent 可先跑
  `--dry-run` 预演并逐条解释。宿主 bash 若无 TTY，实配命令会以 OTP 错误失败——这是预期失败，
  处置 = 把命令原样交给用户终端执行。
- `--dry-run` 不查登录态、不联网写，可放心用作预演。
- scan 的 registry 探测经 `npm view`（尊重 npm 配置链的 registry/代理/私有源凭据）；
  404 判定为「未发布」，其余错误标「状态未知」，不要把 unknown 当 unpublished 处理。

## 失败处置

| 信号 | 成因 | 处置 |
|------|------|------|
| `E404`（trust/scan） | 包不在 registry | 新包先发布（流程 A 第 1 步） |
| 401 Unauthorized | 未登录 / 登录态失效 | `npm login`（交互终端） |
| OTP / EOTP 相关错误 | 需 2FA 且无交互 TTY | 用户终端执行；或网页勾 5 分钟跳过后重跑 |
| `npm trust` 命令不存在 | npm < 11.15 | `npm i -g npm@latest`；Node 版本不满足 12.x 时钉 11.x 末版 |
| 创建报「已存在」 | 同包已有一条配置（registry 每包一条创建语义） | 先 `list` 核对，需要换字段走 `revoke --id` 重建 |
| 配置过期 | 2 天内无成功发布 | `revoke` 后重建，并安排尽快发布验证 |
