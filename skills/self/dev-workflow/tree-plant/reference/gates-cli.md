# 阶段卡：门禁与 CLI（配置字段、命令、case 行格式）

在任务仓库根目录运行。全部产物存全局运行目录 `~/.tree-plant/<仓库目录名>/<分支名>/<slug>-<日期>/`（环境变量 `TP_HOME` 可改基址）。每个命令：跑该阶段检查 → 写运行目录 `run/` 下 `<阶段>.json`（内嵌内容哈希，手改即被后续阶段拒绝）→ 失败时给出可操作的修复提示，退出码 1；失败时另把全部失败项写 `run/<阶段>.problems.json` 并在结论行之后逐项完整打印。

```
node ~/.agents/skills/tree-plant/tree-plant.mjs --run <运行名> <root|trunk|branch|prune|finish|status|explain>
  [--name 枝名] [--revision 修订原因]
```

`--run <运行名>`（或环境变量 `TP_RUN`）必填：缺省运行拒绝启动（退出码 2，提示带示例）。运行目录按 `<仓库目录名>/<分支名>/<slug>-<日期>` 归档；slug 规则与迁移见 SKILL.md 产物存放节。

- 五类 gate：full 流程 = root → trunk → branch×N → prune → finish；core 流程 = trunk（诊断）→ finish。core 与 full 都止于 `finish`。
- `root`：full 静态检查——四文档逐行核对（含功能与用例删减表与实体删减表的行核对与编号对账、枝表与用户可见结果清单的「功能」列引用）、四文档哈希、首次 baseCommit、技能版本、D1 节点攻击记录（五节结构 + 「判定：」行 + 删减复核子表的编号覆盖；登记 session 时核对会话消息覆盖）。首次记录 baseCommit；重跑只更新 docsHash 与修订信息，不前移 baseCommit。
- `trunk` / `branch --name <枝名>`：早期诊断——trunk 跑主干 case、测试套件与类型检查，branch 跑单枝 case + 改动相关单测（`relatedTestCommand`，范围 = 本枝改动相对 trunk 基 commit 的关联测试，vitest related 机器判定）；有 root 基线时两者都按任务根核对范围；core 流程（无 root）另核 D1 节点攻击记录与 acceptance.md「目标与边界」节内的两张删减表；pass 记录不参与 finish 终态。
- `prune`：full 对抗一轮——九份清单攻击 + 机器变异 + 覆盖核对 + 攻击者落盘对账（findings 的 id/severity 与 prune-attacks/ 一致、报出的发现不得消失）；记录 pruneInputHash（含落盘文件）。
- `finish`：core/full 共用的唯一最终命令，见「终裁与交付物」；节点攻击状态（d1 两流程、finish 节点仅 full）写进 finish.json 与完成证明，降级与「已执行」不同形；core 流程另核两张删减表（防 trunk 后删表或改决策）。
- `status`：只读——列出每道 gate 的记录相对当前 HEAD 与文档哈希是否仍有效、失效原因、下一步命令；提示 ABORTED 标记在场；旧 trunk/branch 记录过期只作诊断。
- `explain <命令>`：只读打印该命令的检查项、输入格式、产物、常见失败——不必读源码就知道查什么。
- 启动前置（每道命令）：任务仓必须是 git 仓库且不在 detached HEAD（运行目录按分支归档）；运行目录 `run/` 有 `ABORTED` 标记 = 拒跑；任务仓内有 5.x 旧产物（`.tree-plant.json`、`.run/`、旧文档目录）时自动迁移到运行目录（被 git 跟踪的复制留档原位，未跟踪的搬移；记录写 `run/migrated.json`）。四文档存运行目录 `docs/`，不存在被仓库既有文件占用的目标路径问题。

## 配置字段（运行配置 = 运行目录下的 tree-plant.json）

| 字段 | 含义 |
|---|---|
| `testCommand` | 单测入口；缺省读 package.json `scripts.test`；禁止列出两个以上具体测试文件（手工清单不自动纳入新文件）。**全量口径纪律（2026-12-04 用户裁决 F）**：必须是全量单测口径（CI 同款四线/全包入口），验收 = finish 重跑全量绿；窄化成子集清单 = 验收对未跑线零信号，属配置漂移 |
| `typecheckCommand` | 类型检查入口；缺省交付面含 .ts 时 `npx --no-install tsc --noEmit` |
| `relatedTestCommand` | 改动相关单测入口（2026-12-04 用户裁决 E，branch gate 消费）：关联单测机器判定的 shell 命令（cwd = 任务仓根）；`{changed}` 占位符展开为本枝改动文件清单（空格分隔单引号包裹，含未提交改动；**零改动时框架层短路不执行**——展开为空串后命令与裸跑无参在 argv 上相同，vitest/jest related 会当全量跑）；`{baseCommit}` 展开为枝基线 commit（供 `vitest --changed {baseCommit}` / `jest --changedSince={baseCommit}` 类工具自算 diff；与 `{changed}` 语义不同：不含未跟踪文件、含 merge 带入的上游文件）。通用形态 = `npx vitest related --run {changed}`；项目自己的关联测试脚本（如仓内 `scripts/test-related.mjs {changed}`）同理接入。未配置 = branch gate 红（义务未履行）；显式配 `"none"` = 登记豁免（确无关联单测机制的仓唯一出口，静默跳过不存在） |
| `ignoreChangedPaths` | 显式登记非本任务在途文件（gitignore 风格模式），清洁度检查过滤 |
| `subagentRoles` | `{ deepReview, points, executor }`——deepReview 必配（未配置 root = 红；finish 校验降级登记结构）；points 支持 `{"goalAttack": "<档位>"}` |
| `session` | `{ id, cmd }`——会话标识与含 `{id}` 占位的读取命令（如 `agent-session-reader extract {id} --what user-messages --json --pi=<数据目录>`）；登记后 root/finish 核对攻击报告的用户消息覆盖，不登记 = 该对账不执行 |
| `caseConcurrency` | 实机 case 与变异基线预检的并发度：不写 = 固定 `1`（串行）；显式 `"auto"` = 自适应（1–3）；整数固定并发 |
| `caseRunner` | 整站 case 一次委托外部运行器（shell 形态；实际调用 = `<caseRunner> --cases <in.json> --out <out.json>`，cwd = 任务仓根）。只支持 `caseConcurrency` 固定 1（其余取值入口报错不静默降级）。out.json = 逐案行数组（`{id, exit, ms, stdout}`）或对象形态 `{concurrency, cases}`；`concurrency` 字段透传进并发记录（少报的键按缺省骨架补齐），数组形态（旧运行器）回落 `固定 1`。退出码 0 全过 / 1 有案失败 / 4 全过但墙钟超预算 / 2 运行器环境故障 |
| `caseTimeoutMs` | 单条 case 超时（毫秒，缺省 300000）；验收表「超时」列按 case 覆盖 |
| `testTimeoutMs` | 测试套件与类型检查的超时；未配回落 `caseTimeoutMs` |
| `evidenceRoots` | 别名 → 仓库相对路径；证据引用 `@别名/路径:行号` 按它解析 |

无法识别的键立即报错并列出全部合法键，不静默忽略；流程档位没有配置键，full 判定按四文档与运行记录存在。

## acceptance case 行格式

`| 编号 | 场景 | 命令 | 预期 | 关联 | 并发约束 | 形态 | 超时 | 资源 |`（后四列可选）。数据行单元格数须与表头一致（不一致即红并指出首个错位行——列错位会让可选列整列静默失效）。预期用分号分隔：`exit:0`（缺省）、`contains:子串`、`not-contains:子串`。

- **形态**：`真机`（缺省）= 直跑真实宿主探针/真实二进制；`轻量` = 进程内驱动/静态扫描/拦截器——判定必须读对外可观察事实，mock 内部实现禁止（单测 runner 名精确匹配被拒；单测属 testCommand）。trunk 行形态约束分流程：full 流程 trunk 行全部真机不可退让；core 流程 finish 至少一条 trunk 行真机。回归重跑按登记形态执行；finish 对全部 case 各重跑一次。
- **并发约束**：前置 case 编号（须同关联列）或 `独占`（运行期间没有其他 case 在跑），可都写；不填 = 与其他 case 同时运行。并发下未通过的 case 自动独占复验——单独重跑通过即判通过，照提示补 `独占` 或前置。
- **超时**：毫秒整数，按 case 覆盖 `caseTimeoutMs`。
- **资源**：独占资源键（数据库/端口/应用实例/外部账号）——同一次并发运行内共享同一键的 case 串行；不拦截运行外的其他进程或会话。

触发外部动作的 case 必须隔离成可重跑形态（自带幂等或自建临时测试仓库），人工验收点不能替代它——finish 重跑全部 case，没有按编号沿用旧通过结果的配置。

## 终裁与交付物（finish）

`finish` 是 core/full 共用的唯一最终命令：重新执行测试套件、类型检查、全部 acceptance case（按登记形态）、清洁度、文档引用入库检查（文档引用的任务仓路径须在 HEAD 已提交；四文档自身不入库）、降级登记结构校验；终态两值 delivered / blocked-needs-user，写运行目录 `run/finish.json`。

- **full 流程的 finish 额外核对**（流程档位按四文档与记录存在判定）：root 当前有效——四文档 docsHash 与 root 记录一致，文档变过 = 红并提示先重跑 `root`；prune 当前有效——pruneInputHash 与当前交付文件、findings、coverage、九份清单一致，变过 = 红并提示先重跑 `prune`；范围核对按首次 baseCommit；编号对照检查；修剪发现摘要随交付入库。root 记录被删而四文档仍在 = 按 full 处理并拒绝，不静默降级 core。
- **core 流程的 finish**：不需要 root 与四文档，核 acceptance 全 case（至少一条 trunk 行真机）+ 共同交付检查。
- **完成证明**（运行目录 `run/finish.json`，唯一权威；不入任务仓）：每轮 finish 都写（含未通过轮），`terminal`（delivered / blocked-needs-user）是唯一判定位。内容：终态 / 测试套件与类型检查结果 / 全 case 重跑表 / 任务根与禁改清单核对 / 验收修订（有修订时）/ 合并提交文件清单（有合并时，只列不判）/ 人工验收点（设计声明了人工验收点时）/ 修剪发现摘要（full 流程）/ 机器变异未验证（有未验证条目时）/ git status 清洁快照——全部在记录与 checks 里；另带 `inputs[]`（视图消费的每份 run 记录逐文件 sha256）。完成证明 md 不再落盘：人读视图用 `tree-plant.mjs status --render`（从 finish.json 渲染到标准输出，只读）；记录带整体 sha256 `hash`，重跑 finish 重新生成。
- **结束报告**：运行目录 `run/report.md`——逐 case 结果（含未执行原因）、测试与类型检查结果、修剪发现、残余风险、人工验收点、合并提交文件清单、交付文件清单、case 输出索引、提交记录。

## 超时预算与重跑纪律

宿主对 prune/finish 门禁显式给足超时预算（prune ≥30 分钟、finish 按 case 数与测试套件给足）；机器变异段 540 秒总预算（`TP_MUTATION_TOTAL_TIMEOUT_MS` 可调），报「预算到点」时按建议值设环境变量重跑，预计超过前台上限改后台运行；**禁止用分钟级 timeout 包裹门禁后重复重跑**（历史实证：白耗 19 分钟且该场无终态不可评分）。

**一次门禁运行很贵，红掉之后的目标只有一个：把全部失败项一次拿齐、一次修完，再跑第二轮。**「修一条就重跑门禁看下一条」被禁止——2026-12-16 实测：一个任务的收尾段（12:45 起到晚上）启动了 25 轮 finish 全量，其中多数轮次只修了 1 项、或一项没修——实例残留占端口、默认实例不在线、文档补记让哈希过期、外部会话更新共享实体让快照过期，每一类都白跑了整轮。短路执行（Cheap-First）只省本轮时间，不省下一轮的发现：L1 红修掉再跑才看见 L2 红，L2 修掉再跑才看见 L3 红——三层就是三轮，而本可以一轮拿齐。

红灯后的固定顺序（四步，缺一步不开跑）：

1. **拿齐清单**：读 `run/<阶段>.problems.json` 与 `run/report.md` 的逐 case 结果；门禁短路时（记录带 `stoppedAtLayer`），被短路掉的层用登记的项目入口自行补跑一遍（`typecheckCommand` / `testCommand` / acceptance 表各行命令），把全部层的失败项一次列齐；门禁输出被截断的失败 case 单独跑拿完整输出。清单每一行 = 一个失败项 + 它的输出位置；没有任何失败项的层也要在清单里记「已跑绿」。
2. **派修复子代理全量查明与修复**：一个子代理、一份任务书，输入是整份清单与输出索引（任务书骨架见 reference/dispatch.md「执行角色任务书骨架」）。它对每一行给出根因、修复、最小子集验证——单条 case / 单个测试文件 / 单个类型错误单独跑绿。**子代理不重跑门禁当验证**（验证只用最小子集）；偶发失败按测试稳定性缺陷查根因修掉，不靠重试。派发失败按 reference/dispatch.md「降级登记」回退宿主自任，顺序不变。
3. **宿主核对后再跑**：逐行核对子代理回报的子集验证证据，没有证据的行不算修完；然后过运行前检查——case 依赖的实例/端口/临时服务按 acceptance 表「资源」列核对（残留进程已精确终止、端口空闲、需在线的实例已在线且各实例端口段不重叠）、文档与记录改动（攻击记录增量、快照刷新）已全部落盘并提交、共享实体漂移已刷新、`explain <命令>` 核对本轮改动涉及的检查项与输入格式（格式类问题不靠跑门禁发现）。任何一项没过先处理，不带病开跑。
4. **再跑一次门禁**。第二轮仍红：回到第 1 步，清单 = 本轮全部失败项。

「修一项跑一轮」「为看是不是偶发而重跑」「等环境稳定再跑」「没有清单就重跑」都是违规——开跑前说得出这轮要验证的是哪几行、每行的子集验证证据在哪。
