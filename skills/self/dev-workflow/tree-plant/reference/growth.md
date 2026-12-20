# 阶段卡：生长（层序执行）

本阶段的输入：`run/root.json` 基线、`<specDir>/layers.mjs` 层级数组与 `tests.mjs`、生成视图 `run/views/flow.md`。
产物：各节点实现代码与测试、`run/trunk.json` 与 `run/branch-<标签>.json`（早期诊断记录）、`run/test-revisions.json`（实现代理改测试时）。
门禁契约：`trunk`（trunk 阶段）与 `branch --name <关联层标签>`（其余阶段）——`explain <命令>` 打印检查项清单。

进入本阶段前扎根已结束：压缩上下文或换会话都行，执行阶段只依赖盘上规格与运行记录（见 `reference/dispatch.md`「设计到执行的上下文接续」）。

## 层序执行协议

宿主读 `layers.mjs` 的层级数组与 `run/views/flow.md`，逐层执行；`lib/executor.mjs` 的 `runLayers({ executeNode, integrateLayer, concurrency, nodeTimeoutMs })` 是宿主注入执行回调的库函数——`executeNode` 与 `integrateLayer` 缺省即抛错，宿主没有驱动脚本时按本卡手工编排（同层并发派发、层末亲自做集成核对），语义与库函数一致：

- **层内节点受控并发**：并发度缺省 3（`runLayers` 的 `concurrency`）；声明同一 `resources` 资源键的节点层内互斥——键被持有期间同键节点不启动，启动按声明序首适扫描（被键挡住的节点等键释放，不挡异键节点）。
- **每个节点派一个执行代理**（任务书骨架见下）；节点有 `status: "notImplemented"` 时不派发、被扫描器报出、不计通过——填满实现后删除标记。
- **层末真实集成**：层内全部节点落地后做集成核对（`integrateLayer(nodes, layerOutcome)` 注入；手工编排 = 宿主亲自核对）——真机路径跑通、跨节点装配成立；mock 通过不等于真实时序通过。核对不过 = 本层失败，下一层整体不开始（未执行节点不计通过）。节点有失败或未实现标记的层同样不再做集成核对。
- 可选 `nodeTimeoutMs` 给单节点耗时上限：超时节点判失败，注入的执行不被取消，底层工作终止由注入方负责。

## 执行代理任务书骨架

每个派发点一份任务书，宿主只填路径变量，固定写明「不得向用户提问」：

| 要素 | 内容 |
|---|---|
| 对象 | 节点 `id` 与 `goal`（逐字引用）、所在层号 |
| 输入 | `<specDir>/` 两文件路径、`run/views/flow.md`、本节点 `writes`/`resources`/`tests`、关联 case 行（`tests.mjs`） |
| 约束 | 只改 `writes` 命中的文件；改测试必须登记 `run/test-revisions.json`（字段：修订者、原因、关联设计问题）；不新增解释性注释（新增即红——实现代理移除，必要解释走设计修订改规格并重跑 root）；`notImplemented` 节点填满实现后删除标记；兜底只能降低功能，不得把失败结果当有效输入——失败即拒绝并报错，除非有显式降级依据；安全依据（开关、基线、快照、清单）读取或建立失败时静默当空值继续 = 破坏性降级 |
| 输出 | 实现与测试；交付报告回宿主，探针输出等原始证据落运行目录 `run/evidence/` |
| 等待方式 | 长等待不轮询（见 `reference/dispatch.md`） |

实现代理对测试的修改被机器判据拦：root 冻结的测试文件清单逐文件比对哈希，改动或删除无 `run/test-revisions.json` 登记即红（trunk/branch/finish 全核）。新增测试文件不走修订登记，由任务根范围核对管。

## trunk / branch 门禁（早期诊断）

一层完成或一个阶段完工后跑对应门禁；pass 记录不参与 finish 终态，finish 自己重跑全部 case、测试套件与类型检查。**不得为避开某环节而主动延迟门禁执行。**

- `trunk`：trunk 阶段（`关联层` 为 `trunk`，别名 `e2e` 同效）的 case 全跑（双口径记账 + 预期判据）+ `testCommand` 测试套件 + `typecheckCommand`（配置时）。
- `branch --name <关联层标签>`：其余阶段各跑一次，标签与 `tests.mjs` 登记值一致；跑该标签的全部 case + `relatedTestCommand`（改动相关单测机器判定：未配置 = 红；`"none"` = 显式豁免；`{changed}` 展开为本阶段改动文件清单、`{baseCommit}` 展开为基线提交；零改动短路不执行）。
- 两者共有的层末静态核对：`notImplemented` 节点出声不拦（finish 拦）、节点 `tests` 字段指向的单测文件在场；基线复检（骨架冻结、intent 指纹、注释基线比对——新增/改写解释性注释红，基线注释被删与新增指令注释只出声、技能版本与 root 记录不同出声、测试修订登记）与范围核对（改动 ⊆ 任务根 ∪ 规格目录、禁改路径零触碰、节点 writes 认领、符号链接改动即红）。
- 慢测试设计期攻击随骨架一轮完成（不迭代到收敛），生长阶段不补攻击：root 已把攻击队列非空判红（未豁免、缺攻击记录、指纹不符、证据链接无效）；上限值或命令在生长阶段变了时旧豁免指纹失效，须回设计期重攻并登记 `run/exemptions.json` 后重跑 `root`（见 `reference/prune.md`「慢测试豁免登记」）。

早期诊断语义：case 与套件红即停在本层修复，不推进下一层；修复后重跑该门禁再继续。

## 多阶段并行与合并

各阶段共用 root 基线与任务根，可并行开发，互不锁范围；阶段间不串改由 finish 全量回归兜底。合并上游改动不计入范围核对（first-parent）；冲突解决里改了什么由门禁按合并提交列出文件名（只列不判）供人复核。

## 重跑纪律

门禁红掉之后只有一种走法——拿齐全部失败项、一次修完、再跑下一轮：`run/<阶段>.problems.json` + 逐 case 输出，一个修复子代理按清单全量修复，宿主逐行核对后再跑。「修一条跑一轮」「为看是不是偶发而重跑」都是违规。细则见 SKILL.md「重跑纪律」。
