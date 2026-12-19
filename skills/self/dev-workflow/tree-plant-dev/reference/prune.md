# 阶段卡：修剪（对抗一轮 + 处置表 + 修复波次 + 定向复审 + 升格）

本阶段的输入：全部枝提交、九类缺陷清单（`cards/`）、全量 diff、设计文档第 3/4 节。产物：运行目录 `run/prune-attacks/<清单编号>.json`（攻击者随写随落）、`run/prune-findings.json`（宿主汇总处置）、`run/prune-coverage.json`（逐探针回报）、`run/prune.json`（含 pruneInputHash）。门禁契约：`prune`（`explain prune` 给出检查项清单）。

pruneInputHash 覆盖任务根内交付文件、prune-findings.json、prune-coverage.json、`prune-attacks/` 落盘文件、九份清单和技能版本；finish 用它判定 prune 是否当前有效——hash 对不上 = 红并提示先重跑 `prune`，提交但内容不变不触发。攻击者落盘文件是对账基准（`prune` 核对 findings 的 id 与 severity 与落盘一致、报出的发现不得从 findings 消失）——落盘内容在 prune 后被改写会让 hash 失效重跑。

## 攻击派发

九份缺陷检查清单分三组（清单 1 到 3、清单 4 到 6、清单 7 到 9），每组一个 subagent（深评角色），武器 = 全量 diff（`git diff $(jq -r '.baseCommit // .commit' <运行目录>/run/root.json)..HEAD`，含工作区）+ 设计文档第 3/4 节 + 真实宿主探针 + 缺陷检查清单。**攻击目标含设计文档第 4 节声明的每个必要非功能项**（如「原子写」声明即触发写中途 kill 探针）。攻击者任务书只给 diff 命令、四文档路径与本组三份清单路径（全部可自行执行的输入，不粘贴内容）；任务书不得预先把某份清单或某个探针降格为「确认性记录」——适不适用由攻击者读过代码后回报。**攻击者任务书写明不得占用 case 声明的资源键**（acceptance「资源」列）。

攻击者只产出两样、不做处置：
1. **发现**：格式见下方「回报格式」。
2. **逐探针回报**：所辖三份清单「探针形态」小节的每个编号项与子项各报一行执行结果，没执行或不适用的也占一行。

修剪轮不设适用条件（九类清单始终执行）；清单适用性由攻击者读过代码后回报。

## 回报格式（九份清单共用，单源）

发现四项信息（`id` / `category` / `finding` / `reproCmd` + 证据输出）外加两栏：`severity`（1–4 整数——1 数据破坏/静默放行/安全；2 主路径功能错；3 边界与体验；4 文档与卫生）与 `reproCost`（复现成本一句话：重新复现要几步/多久）。攻击者随写随落：发现即写运行目录 `run/prune-attacks/<清单编号>.json`，中断后只补没落盘的清单。逐探针回报照「攻击派发」第 2 项。处置（fixed / refuted / registered）由宿主汇总后写，见下方「处置表」。

## 处置表（宿主汇总，先分级再修）

逐条转发原始发现清单（禁止归纳合并），写运行目录 `run/prune-findings.json`。每条发现给三种处置之一，外加修复波次与资源键：

- **fixed**：附修复 + 回归 + 机器变异记录 `mutation:{file,pattern}`（门禁删除命中行后复跑 reproCmd 必须转红；自报 mutationEvidence 文本不再被接受）、修复波次 `wave`（≥1 整数）、资源键 `resourceKey`（可选；同文件或同资源键的修复串行）。策略：**严重度一级的发现必须修，二级没有登记出口（必须修，或改 refuted 附证据）**；登记出口只开放给三、四级。
- **refuted**：附复现不成立的证据。
- **registered**（= 裁决请求）：附理由 + 选定读法 `reading`、代价 `cost`、反例 `counterexample` 三要素，标记给用户/评分方裁决，不自动放行；保护行（开关与状态转移表保护=是的行）没有登记出口。处置判断拿不准的发现原样保留并标注待定，不得靠猜关闭。

**修复波次**：同文件或同资源键的发现串行（同波次内排先后），其余并行；全部波次落地后只做一轮升格、prune 门禁、定向复审——修复回归从每批一次降到每轮一次（实证：修复循环里手跑全量回归 10 次合计 48.4 分钟）。处置表先给用户看（有用户时）；授权托管按策略执行，并在汇报里写「继续修还要多少」。

## 定向复审与升格（fixed 的收尾）

**定向复审**（深评角色小派发——输入是修复 diff、findings 文件与任务仓路径）：逐个修复点检查修复本身是否引入清单所列类别的新缺陷（历史实证：修复引入 claim 机制直接产生 4 条新发现）；对修复新增的代码重跑卫生项（零引用导出、同构重复函数），并核对文档与改后的行为一致；**同构漏口核查**：发现违反某条不变量时，修复点在共享调用点的每个入口复跑同一注入（历史实证：F1 只修了通配触发路径、F7 修了 run 入口漏了 init 入口）。定向复审的新发现走同一套分级，上限两轮。

**升格**：fixed 发现的复现探针升格为 acceptance case 或单测，重跑相关 gate；升格断言写对外可观察行为，只断言内部标记位翻转不算回归证据；升格时同步复跑全部攻击探针，修复改变探针前提则更新预期再复跑——崩着的探针 = 证据链断点；修复引入新的状态源或判据时，升格断言须覆盖该谓词的全部既有消费点且双向断言；发现违反某条不变量时，升格 case 必须覆盖会破坏该不变量的全部步骤。

跑 `prune`。宿主对 prune 门禁显式给足超时预算（≥30 分钟）；机器变异段门禁自身有 540 秒总预算（`TP_MUTATION_TOTAL_TIMEOUT_MS` 可调），报「预算到点」时按建议值设环境变量重跑；**禁止用分钟级 timeout 包裹门禁后重复重跑**（历史实证：宿主 timeout 590s 两次杀死 prune，白耗 19 分钟且该场无终态）。prune 红掉后的重跑顺序照 `reference/gates-cli.md`「超时预算与重跑纪律」四步走；findings / coverage 的字段与裁决三要素这类格式红项，先用 `explain prune` 核对并一次改齐，不靠一轮轮重跑 prune 去发现（2026-12-16 实测同一份 findings 因 `finding` / `wave` / `reason` 三个键名分三轮才改齐）。

修剪收尾后、`finish` 之前执行 **finish 节点目标攻击**（仅 full 流程，见 reference/goal-attack.md）；其后交付内容再变时，按证据新鲜度恢复顺序重跑受影响门禁并重跑该攻击。

## findings 文件格式（宿主汇总时写）

```json
[{ "id": "P1", "category": "card-01", "finding": "现象一句话", "status": "fixed",
   "reproCmd": "node probe/x.mjs", "mutation": { "file": "src/protect.mjs", "pattern": "保护代码行独有字符串" },
   "severity": 2, "reproCost": "一条探针约 0.3 秒", "wave": 1, "resourceKey": "fs" },
 { "id": "P3", "category": "card-05", "finding": "现象一句话", "status": "registered",
   "reason": "一句话理由（裁决请求）", "reading": "选定读法", "cost": "代价", "counterexample": "反例",
   "severity": 4, "reproCost": "构造极端环境约 10 分钟" }]
```

机器变异的判定细节：门禁先做**基线预检**（不摘代码跑一次 reproCmd，必须绿并量出健康时长），再**逐条摘掉命中行复跑**；非零退出 = 杀死，零退出 = 存活（红）；挂起/超软上限（基线 ×2 + 20 秒）/预算到点记「未验证」不红不绿，进结束报告残余风险与完成证明单列节，交用户/评分方人工复核。并发度沿用 `caseConcurrency`（只作用于基线预检），变异复跑全局串行。reproCmd 自带截止时刻，结束前清掉自己起的进程。

## 修剪覆盖文件格式（宿主汇总时写）

```json
[{ "card": "card-01", "probe": "1", "outcome": "case", "refs": ["B3"], "note": "升格为验收 case B3" },
 { "card": "card-03", "probe": "1", "outcome": "finding", "refs": ["P1"], "note": "报出发现 P1" },
 { "card": "card-05", "probe": "5c", "outcome": "registered", "note": "未测形态，已登记进显式不做表" }]
```

`card` = 清单编号，`probe` = 清单内检查项编号（子项写 `5c`），`outcome` 五选一：case / finding / registered（登记进显式不做表，「项」列写 `card-05/5c` 记号）/ clean / not-applicable；`note` 非空。没执行但适用的探针只能填 registered（须在显式不做表登记取舍），不得记 clean。registered 两处含义不同：findings 文件里是「不修、登记理由」，覆盖文件里是「登记进显式不做表」——发现的 status=registered 时，它的探针 outcome 填 finding。`prune` 门禁逐项机器核对：记录齐全（不缺、不多、不重）、outcome 合法且 note 非空、编号真实存在、registered 有显式不做记号、每条发现都有探针认领且清单编号一致。保护行（保护=是）对应的探针不能以 registered 收尾；适用时补验收 case，不适用须给出真实的不适用证据，不能靠登记放行。registered 的记号会把流程内部编号带进设计文档——设计文档须附「### 编号对照」小节（templates/design.md 已带），否则 finish 编号对照检查红。
