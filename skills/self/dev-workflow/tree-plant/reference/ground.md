# 阶段卡：扎根（规格两文件 + intent 快照 + root 基线）

本阶段的输入：任务仓（git worktree 根）、用户会话、任务仓既有验证入口。
产物：`<specDir>/layers.mjs` 与 `tests.mjs`、交付目录 `run/intent.json`、`run/goal-attack-d1.md` 与伴生 `run/goal-attack-d1.json`（或 `run/goal-attack-degraded.json` 降级登记）、`run/root.json`、生成视图 `run/views/{scope,cases,flow}.md`、`run/comment-baseline.json`。
门禁契约：`root`——`node ~/.agents/skills/tree-plant/cli/gate.mjs explain root` 打印检查项清单，逐条核对以它为准。

扎根产出的是可执行规格：层级与范围在 layers.mjs，测试注册在 tests.mjs，它们是唯一权威源。说明性内容由 root 生成的三个只读视图承担，不另写设计文档；小决策写注释，注释只写「为什么」。

## 操作序列

1. **宿主盘点任务仓既有验证入口**：盘两行落 `run/evidence/env-inventory.json`（真机验证入口、登记清单，每行 `{项, 内容, 依据}`，没有写「无——理由」），测试与类型检查入口填交付配置（交付目录 `tree-plant.json`）的 `testCommand` 与 `typecheckCommand`。
   - 真机 case 的命令优先调用项目既有验证入口，不叠第二套门禁；写 case 的深评角色与 card-07 攻击者读 `env-inventory.json`。
   - `testCommand` 必须是全量口径（CI 同款入口）；列出两个以上具体测试文件即视为手工清单，新测试文件不会自动纳入——用目录或通配。
   - `testCommand` 不配时门禁缺省读 package.json 的 `scripts.test`；两处都没有，trunk/finish 的测试套件关红。
   - `typecheckCommand` 只在配置时跑；交付面含类型检查的仓必配。
2. **深评角色产骨架与测试注册**（派发见 `reference/dispatch.md`）：把 `~/.agents/skills/tree-plant/templates/skeleton/` 两文件整份拷进任务仓 `<specDir>/`（目录名由交付配置 `specDir` 声明，缺省 `spec`），按节点提示替换样例值。写法要点（结构校验以门禁报错为准，逐条对照不靠猜）：
   - **层级拆到「每节点一个可派发任务」**：`layers` 是层级数组，每层一个节点数组；层序 = 执行顺序，无图调度、无跨层抢跑。
   - **层覆盖判据**：下层节点 `goal` 按词边界引用上层节点 `id`（写「承接 <上层id>…」）；每个上层节点至少被相邻下层一个节点的 goal 引用。两条任一违例 root 红。
   - **G12 登记顺序**：`cases` 数组顺序 = 登记顺序，E2E/trunk 行（`关联层` 写 `trunk`，别名 `e2e` 同效）必须先于领域流程行；一旦出现领域流程行，其后不得再有 trunk 行。反序 root 红并点名下标。
   - **必填字段**：节点 `id` 全局唯一、`goal` 非空；case 必填 `id`、`命令`、`关联层`；其余字段在场即校验（形态只认 `真机`/`轻量`）。
   - **资源列可为空数组**：`资源` 写 `[]` = 无资源键（模板约定）；`关联层` 不允许空数组。
   - **样例是三层（full 形态）**：`templates/skeleton/layers.mjs` 的样例为三层——层数 ≥ 3 即命中 E10 阈值；core 任务删到两层再填，否则 root 按 E10 红。
   - **上限与 unknown**：`上限wall` / `上限cpu` 按毫秒登记预计耗时；CPU 无法估计写 `"unknown"`（显式登记缺测口径，不是漏填）。两上限都空 = 无放行依据，root/finish 红出声。
   - **豁免证据链接**：超审查阈值（缺省 500ms，`slowTestThresholdMs`）的 case 自动入慢测试攻击队列；豁免 = 允许更高上限，须同时登记上限值与证据链接，链接指向交付目录 `run/reviews/slow-attack.md`（叙述 md，供人读）。豁免有效的机器判据三件同时成立：伴生清单 `run/reviews/slow-attack.json` 有该 case 条目且 `verdict` 为「支持」（清单是门禁对账的唯一依据）；条目指纹 = 当前登记指纹（`lib/slow-tests.mjs` 的 fingerprintExemption 现算）；md 该 case 判定行与清单同值——任一不成立 = 豁免失效。`run/exemptions.json`（`[{ id, fingerprint }]`）由门禁 `root` 通过时从清单回写（只收「支持」条目），宿主不写。root 核对设计期慢测试攻击：队列非空（未豁免、缺攻击记录、指纹不符、证据链接无效）即红——core 档位没有 prune 轮，不能等 finish 才出声。
   - **lockedGlobs 每条命中**：设计锁定文件 glob 逐条须命中 ≥1 文件（拼错路径 root 红并点名该条）；`full` 档位 lockedGlobs 不得为空。规格两文件本身恒入冻结清单，不必写进 lockedGlobs。
   - `taskRoots` 非空（改动范围白名单，路径段级比较）；`forbiddenPaths` 可空；规格目录自动计入任务根，不必重复声明。
   - 骨架代码（模型、状态机、流程壳、节点壳、测试壳）由设计代理在任务仓源码目录选址，随任务仓类型检查编译；受哈希保护的设计锁定文件用 `lockedGlobs` 圈出。
3. **导出 intent 快照**（宿主亲自做；目标攻击与范围溯源按它回对用户原话）：会话读取工具取用户消息 JSON，导入落盘交付目录 `run/intent.json`。可直接用的片段（在交付目录执行；`session` 先登记进 `tree-plant.json`）：

   ```sh
   node --input-type=module <<EOF
   const fs = await import("node:fs");
   const { execFileSync } = await import("node:child_process");
   const { pathToFileURL } = await import("node:url");
   const cfg = JSON.parse(fs.readFileSync("tree-plant.json", "utf8"));
   const out = execFileSync("sh", ["-c", cfg.session.cmd.replace("{id}", cfg.session.id)], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
   const intent = await import(pathToFileURL(process.env.HOME + "/.agents/skills/tree-plant/lib/intent.mjs").href);
   const { snapshot, problems } = intent.importIntentExport(JSON.parse(out), { sessionId: cfg.session.id });
   if (problems.length) { console.error(problems.join("\n")); process.exit(1); }
   const r = intent.reexportIntentSnapshot({ snapshot, snapshotPath: "run/intent.json" });
   console.log(r.action === "noop" ? "快照指纹一致，无操作" : "已写入 run/intent.json，指纹 " + r.fingerprint.slice(0, 12) + "…");
   if (r.differences.length) console.error("差异 " + r.differences.length + " 条：", r.differences);
   if (r.problems.length) { console.error(r.problems.join("\n")); process.exit(1); }
   EOF
   ```

   导入拒绝残缺清单：单次读取被截断（`details.count` 与条数不等）时导入失败——按 turn 分段读取（`--turns` 逐段）合并 items 后再导入。快照落盘即冻结：手工编辑不是修改通道，重新导出覆盖恢复并登记差异（新增/变更/多余条目）；同指纹重导出无操作。

   快照冻结后用户再发消息（含范围变更、补充约束）时门禁不会提示——宿主负责重新导出（差异登记）并重跑受影响门禁；`status` 只在快照文件被改动时报「intent 已被改动」，不比较会话。压缩上下文或换会话后的第一个动作照 SKILL.md「托管前置」重读范围视图，顺带核对快照之后有没有新消息。
4. **d1 目标攻击**（core/full 都做）：派独立攻击者读 `run/intent.json` 用户原话，先独立复述目标，再对照规格与生成视图逐条核对——协议、固定任务书与处置出口见 `reference/goal-attack.md`。发现交宿主修订规格后重导出快照并重攻一轮，不与攻击者迭代到收敛。
5. **root**：冻结全部基线。检查项按 `explain root` 执行，不增不减：同一 worktree 单活跃交付（已有活跃交付红）、规格两文件可加载与结构校验、层覆盖核对、lockedGlobs/testGlobs 每条命中、G12 登记顺序、E10 档位判定（`specVersion`/`flowTier` 必填 + 六阈值校验，只升不降）、放行口径预检（每 case 须有上限与硬超时依据）、总耗时预估（超上限或不可判定红）、设计期慢测试攻击队列核对（队列非空红）、骨架哈希基线冻结（lockedGlobs + 规格两文件 sha256）、测试注册基线、注释基线快照（非 js/ts 扩展名不解析，逐文件登记进 `limitations[]`，出声不拦截）、intent.json 在场与指纹、D1 攻击伴生清单核对（集合对表 + quote 逐字对照，叙述 md 只核判定行；含降级登记）、生成三视图、范围核对（改动 ⊆ 任务根 ∪ 规格目录，禁改路径零触碰；节点声明 writes 时改动文件须有节点认领）、`subagentRoles.deepReview` 必配。`layers.mjs` 未声明 `goals` / `exclusions` 时 root 出声（视图按未声明渲染）。红 root 不刷新任何基线也不写活跃登记；通过后 `run/root.json` 记录 baseCommit（重跑不前移）、`skillVersion` 与 `limitations[]`，并写活跃交付登记。
6. **托管前置呈报**：root 之后、生长之前，把 `run/views/scope.md`（任务根、禁改路径、显式不做、目标清单摘要）与 `run/views/cases.md`（验收全表）原样呈报用户，**停等一句确认**；授权托管发生在呈报之前的，先呈报再继续。确认之后不再逐项请示（细则见 SKILL.md「托管前置」）。

## 慢测试设计期攻击

超审查阈值（缺省 500ms，`slowTestThresholdMs`）的 case 组成攻击队列，在设计期随骨架完成一轮攻击（不迭代到收敛；core 档位同样做——没有 prune 轮）。派深评角色 subagent（派发不填模型档位），任务书用下方固定文本，宿主只填尖括号占位，不改写其余文字。产物两份，各角色写什么：

| 角色 | 写 | 不写 |
|---|---|---|
| 攻击者（深评角色，派发不填模型档位） | `run/reviews/slow-attack.json` 条目 + `run/reviews/slow-attack.md` 叙述（含每 case 判定行） | 不改 `tests.mjs`、不改 `exemptions.json` |
| 宿主 | `tests.mjs` 的 `豁免证据链接`（指向 md） | 不改攻击者的清单与叙述；**不写 `exemptions.json`** |
| 门禁 | `run/exemptions.json`（root 通过时从清单回写，只收「支持」条目） | 不改清单与叙述 |

宿主经手机器消费文件的环节为零。伴生清单是机器对账的唯一依据；md 供人读，门禁核判定行。

### 固定任务书（模板）

```text
你在扮演「慢测试设计期攻击」角色：独立审查测试注册里超过审查阈值的 case，判定每条的「慢」
是否成立、是否允许豁免。任务仓路径：<任务仓路径>，交付目录路径：<交付目录路径>，规格目录：<specDir>。
纪律：
1. 只读 <specDir>/tests.mjs 与交付配置 tree-plant.json 的 slowTestThresholdMs，自己算出攻击队列
   （上限或实测任一超阈值的 case），不采信宿主给的清单。
2. 逐条串行实跑一次（命令原样，cwd = 任务仓根），记录墙钟与 CPU，判断慢的原因
   （真实外部集成 / 无界等待 / 可优化）。不并发，不占用其他 case 的资源键。
3. 指纹对登记行现算——用下面这条命令，只替换 <caseId>，不要手抄登记行（抄错一位指纹就不符）：
   node --input-type=module -e 'const { pathToFileURL } = await import("node:url"); const s = await import(pathToFileURL("<任务仓路径>/<specDir>/tests.mjs").href); const m = await import(process.env.HOME + "/.agents/skills/tree-plant/lib/slow-tests.mjs"); console.log(m.fingerprintExemption(s.cases.find((c) => c.id === "<caseId>")))'
输出两份（只写这两个文件）：
1. 伴生清单 run/reviews/slow-attack.json（门禁对账的唯一依据）：顶层数组，每条
   { "caseId": "<case id>", "verdict": "支持 | 反对 | 待核实", "fingerprint": "<你现算的指纹>", "reason": "<非空：为何慢且可接受 / 应优化的方向 / 缺什么才能定论>" }
   队列内每条 case 恰有一条；重攻时覆盖同 caseId 条目。
2. 叙述 run/reviews/slow-attack.md（供人读）：每 case 一节，首行写「<caseId> 判定：支持 | 反对 | 待核实」
   （与清单同值，门禁核对），其后写实测数字、慢的原因、建议。
硬约束：全程只读（除两份产物）；不执行 git 写操作；不向用户提问。
```

## 设计修订通道

规格两文件、锁定文件、层级、范围在 root 后需要改动 = 设计修订：改 `<specDir>/` 两文件（或经 `layers.mjs` 调整 lockedGlobs 声明）→ 重跑 `root` 更新基线 → 受影响门禁重跑。修订后 intent 快照有变时先重新导出再重攻 d1。实现文件的问题不走本通道——回执行代理修。

## 显式不做（exclusions）

非功能项只做「不做的话三个月内必出问题」的部分，其余在 `layers.mjs` 增加导出 `const exclusions = [...]` 声明显式不做；范围确认视图按声明渲染，未声明时视图按「未声明」渲染并附登记提示，root 另出一行 notes（`goals` / `exclusions` 未声明，点名缺哪个）——范围呈报必须能回答「排除了什么」。显式不做不是放弃记录：每条写明代价，是范围呈报的一部分。题目提及的能力不得列进 exclusions，只能以简化实现加声明代价的形态存在。

## 事实核查记录

设计只准建立在事实上。三类前提各有唯一落点：

- **事实**（设计建立在什么外部契约上）：骨架 why 注释（接口形态 + `文件:行号`）。事实不另设登记行——再登记一份就是同一事实两处写，分歧时没有裁决规则；card-07 探针 0 按注释逐行打开源码核对。
- **推断与虚构**：`run/evidence/assumptions.json`（顶层数组，条目 `{id, 论据, 分类, 说明, 处置?}`，分类二值 `推断` / `虚构`）。深评角色产骨架与测试注册时随写，生长期增量。虚构行必填 `处置`（写明删除了哪条依赖它的方案分支：节点 / case / 接口调用点）；推断行的 `说明` 建议写怎样升级为事实——核实后事实写进骨架 why 注释并删本行，跑不通则登记进 `unverified-risks.json`。虚构论据（无依据臆断）不得只写在文档里：登记虚构行并写明处置。
- **未核实风险**：`run/evidence/unverified-risks.json`（数组或 `{ "unverifiedRisks": [...] }`），finish 把清单原样带进报告。推断行若是交付风险，另在此登记——两处回答不同问题（「设计建立在什么上」对「交付时什么没核实」），不是同一事实的两份表达；对应关系是人读义务，门禁不做文本互引核对。

门禁核对强度（两份登记都是可选登记，root 与 finish 共用一个核对函数）：缺失只出声不拦——`env-inventory.json` 出声提示盘两行（真机验证入口、登记清单）；`assumptions.json` 出声，推断行列 id（核实后事实写进骨架 why 注释并删行，仍是风险的登记进 `unverified-risks.json`），虚构行列 id 与处置；在场核形态，形态不符逐条点名红（`env-inventory.json` 缺行 / 重复行 / 占位内容 /「无——」后为空 / 依据为空；`assumptions.json` id 缺失或重复 / 分类非二值 / 虚构行无处置或处置占位 / 论据为空）；不可读或损坏红（现象分口：不可读 / 非法 JSON / 顶层非数组）。`unverified-risks.json` 现状不变（缺失出声、形态不符红、损坏红）。

## 档位判据（文字）

适用性三问只作「声明 full 的文字判据」，无机器字段：①破坏性操作（删除、覆盖既有对象）有一，或②并发或共享状态、③不可信输入与外部进程输出全有 → 声明 `flowTier: "full"`。机器部分另由六阈值校验兜底（case 12 / 慢 4 / 层 3 / 节点 10 / 锁定文件 16 / 资源键 3，任一命中即必须 full，只升不降）——声明 core 但命中阈值 root 红，门禁不自动升级。

## 同一 worktree 单活跃交付

同一 worktree 同时只允许一个活跃交付，由门禁强制（不是宿主自律）：

- 登记文件：`<TP_HOME>/active/<任务仓根 realpath 的 sha256 前 16 位>.json`，内容 `{ repoDir, runDir, branch, rootedAt }`。
- `root` 前置：登记指向别的交付目录，且那个目录有 `run/root.json`、无 `run/finish.json` = 活跃 → 红（提示含该交付目录、登记文件路径与「删除登记文件后重跑 root」的恢复动作）；指向本交付批次、目录已不存在或已 finish = 不活跃，可覆盖。
- `root` 通过时写登记（先登记再建基线）；`finish` 收尾删本交付批次的登记（`delivered` 与 `blocked-needs-user` 两种终态都算收尾），收尾后本 worktree 可起下一个交付批次。
- 登记不可读、损坏或形态不符 = 红（损坏不冒充缺失）；`status` 打印登记行（本交付批次 / 别的交付批次 <交付目录> / 无）。
- 并行任务走不同 worktree。交付名与交付目录的解析规则、`TP_HOME`/`TP_RUN` 重定向见 `reference/real-repo.md`。

## 6.x 旧目录只读

7.0 不迁移 6.x 旧交付目录：旧目录与 7.0 交付目录只读并存，不做写迁移。判别：目录的 `tree-plant.json` 无 `specVersion`/`flowTier` 即 6.x 目录。行为三条：

- 写命令（root/trunk/branch/prune/finish）对旧目录直接红出声（配置校验先于一切写盘，`specVersion` 须为 1、`flowTier` 必填）——不崩溃、不静默改写。
- `status` 对旧目录只读可用（按记录逐行列出通过状态）。
- 在途的 6.x 交付不由 7.0 CLI 续跑，按旧流程收尾：从 git 历史取回转正提交之前的 CLI 副本，在原目录续跑。
