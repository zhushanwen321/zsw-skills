# 阶段卡：修剪（仅 full；九份清单攻击 + 处置 + 定向复审）

本阶段的输入：`run/root.json` 基线、九份缺陷清单（`cards/card-01`–`card-09`）、全量 diff、规格两文件与实现代码。
产物：`run/prune-attacks/<组>.json`（攻击者随写随落）、各攻击者的 md 报告（供人读）、`run/prune-findings.json`（宿主汇总）、`run/prune.json`（含 pruneInputHash）。
门禁契约：`prune`——仅 `flowTier: "full"` 可跑（core 误跑直接红）；`explain prune` 打印检查项清单。

攻击对象 = 规格两文件（layers.mjs / tests.mjs）+ 测试注册 + 实现代码。修剪审「写下的目标是否被忠实实现」，与目标攻击（审「写下的目标是不是用户的目标」）分工不同。修剪轮不设适用条件，九份清单始终执行；清单适用性由攻击者读过代码后回报。

## 攻击派发

九份清单分三组（清单 1–3、清单 4–6、清单 7–9），每组一个深评角色 subagent，三组并行各攻一轮。武器 = 全量 diff（`git diff <root.json 的 baseCommit>..HEAD`，含工作区）+ 规格两文件 + 真机探针 + 本组三份清单。任务书只给可自行执行的输入路径，不粘贴内容；写明不得占用 case 声明的资源键（`tests.mjs` 的 `资源` 列）；不得预先把某份清单降格为「确认性记录」——适不适用由攻击者读过代码后回报。

攻击者只产出发现、不做处置，随写随落：发现即写运行目录 `run/prune-attacks/<组>.json`，中断后只补没落盘的组。结构化清单形态（门禁对表基准）：

```json
[
  { "id": "P1", "severity": 1, "category": "card-01", "finding": "现象一句话，带可复现命令与证据输出" },
  { "id": "P2", "severity": 3, "category": "card-05", "finding": "…" }
]
```

`severity` 为 1–4 整数：1 数据破坏/静默放行/安全，2 主路径功能错，3 边界与体验，4 卫生类。发现须可复现（带命令与证据）；不可复现的疑点只能进 md 报告供人读，不进结构化清单。

## 门禁核对（prune）

- 前置：全部枝提交——任务根 ∪ 规格目录内不得有未提交改动；基线复检（骨架冻结、intent 指纹、注释比对、修订登记）。
- `run/prune-findings.json` 在场且形态合法（数组或 `{ "findings": [...] }`，每条须非空 `id`；零发现写 `[]`）。
- `run/reviews/` 攻击记录在场，逐文件 sha256 计入 prune 记录。
- 结构化清单对表：`run/prune-attacks/*.json` 里每条带 `id` 的发现必须进 `prune-findings.json`（攻击者报出的发现不得删除——删发现 = 绕过处置出口）；同 `id` 的 `severity` 必须与攻击者落盘一致（severity 是攻击者判读，宿主汇总不得改写，有异议写裁决说明）；findings 多出的条目不拦（复审/升格来源）。
- 慢测试豁免指纹核对（失效出声，finish 终裁）。
- 计算 `pruneInputHash`。

## pruneInputHash 的组成

`pruneInputHash` = sha256(JSON.stringify({ skillVersion, repo, run }))，三段：

- `skillVersion`：当前技能版本（SKILL.md frontmatter 的 version）——技能升级后判定口径可能变，旧 prune 证据不再证明新口径下干净。
- `repo`：root 冻结清单（lockedGlobs 命中集 + 规格两文件）逐路径的当前 sha256 映射（文件缺失记 null，不冒充在场）。
- `run`：运行记录逐文件 sha256 映射——`prune-findings.json`、`run/reviews/` 全部攻击记录、`run/prune-attacks/*.json` 攻击者落盘清单、`test-revisions.json`、`comment-baseline.json`、`exemptions.json`、`intent.json`；不在场的文件不进映射。两个目录按文件名码元序固定排序，prune 与 finish 两侧指纹逐字节可比。

不含九份清单本身。finish 用它核对「prune 之后这些输入没变」——任一组成变化 = 修剪证据过期，红并报「prune 证据已过期（pruneInputHash 与当前骨架/发现/攻击者清单/技能版本/登记文件不符）」，要求重跑 `prune`。

## 处置表（宿主汇总，先分级再修）

逐条转发原始发现（禁止归纳合并——两份清单交界处的缺陷只在全量原始清单里暴露），写 `run/prune-findings.json`。每条发现给一个分级：

- **must-fix**：必修。严重度一级的发现必须落在此级；二级没有登记出口（必须修，或给出复现不成立的证据后按 refuted 关闭）。
- **suggestion**：建议级，宿主裁量修或不修，记录取舍理由。
- **registered**：裁决请求——附三要素：选定读法、代价、反例，交用户裁决，不自动放行。登记出口只对低严重度发现开放。

全部 must-fix 由修复者一轮全量修（修复 + 最小子集验证，子代理不重跑门禁当验证）；同文件或同资源键的修复串行，其余并行。**不得为避开复审而把发现降级登记。**

## 定向复审（一轮）

全部修复落地后做一次定向复审（深评角色小派发——输入是修复 diff、findings 文件与任务仓路径）：

- 逐个修复点检查修复本身是否引入清单所列类别的新缺陷。
- **同构漏口核查**：发现违反某条不变量时，在共享调用点的每个入口复跑同一注入——只修通配触发路径、漏其他入口 = 同构漏口。
- 对修复新增的代码重跑卫生项（零引用导出、同构重复函数）。

复审新发现走同一套分级；上限一轮，复审后重跑 `prune`。

## 升格

fixed 发现的复现命令有长期回归价值的，升格为 `tests.mjs` 登记行或既有测试文件的用例——升格动规格两文件 = 设计修订通道（改完重跑 `root`）。升格断言写对外可观察行为，只断言内部标记位翻转不算回归证据。

## 慢测试豁免登记

超审查阈值的 case 在设计期随骨架完成一轮攻击（不迭代到收敛）；豁免登记 `run/exemptions.json`（`[{ "id", "fingerprint" }]`，指纹 = `lib/slow-tests.mjs` 的 fingerprintExemption——绑定 id、命令、上限wall、上限cpu 四要素）。上限值或依据变化后指纹不符 = 旧豁免失效，须重新攻击换发；证据链接须指向 `run/reviews/` 内在场且含该 case id 的攻击记录。root 先核一轮：队列非空（未豁免、缺攻击记录、指纹不符、证据链接无效）即 root 红——core 档位没有 prune 轮，设计期攻击不做不能拖到 finish 才出声；prune 阶段失效出声（不红），finish 队列未清空红。`run/exemptions.json` 不可读、损坏或形态不符时按空集参与核对（豁免全体失效入队，更严方向不假绿）并红出声。

## 收尾

重跑 `prune` 通过后、`finish` 之前执行 finish 节点目标攻击（见 `reference/goal-attack.md`）；其后交付内容再变时，按 SKILL.md 变更恢复顺序重跑受影响门禁并重跑该攻击。宿主对 prune 显式给足超时预算（≥30 分钟）；**禁止用分钟级 timeout 包裹门禁后重复重跑**。prune 红掉后的重跑顺序照 SKILL.md「重跑纪律」；字段格式类红项先用 `explain prune` 核对并一次改齐，不靠一轮轮重跑去发现。
