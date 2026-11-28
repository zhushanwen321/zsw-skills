# 操作步骤

## 第 0 节 状态的三个来源

说一个评测的状态，只用下面三种词，不混用。

- **记录里的状态**：`skill-optimize` 记录的进度，共七种。created 已登记，dispatched 已启动，running 在跑，terminal 已结束，scored 已评分，archived 已停用，superseded 已被替代。终止流程另有 stopping（见 references/termination.md）。
- **程序判断的结果**：`skill-optimize status` 对每个评测给出的 verdict（第 3 节的表）。
- **会话的结果**：会话数据库里每个会话的 `last_outcome`，取值 completed、interrupted、error 或空。它在一轮对话结束时更新，不代表整个评测做完了。

汇报现状必须现查 [HISTORICAL]：只引用 status / close 当前的输出，ZCode 界面显示的状态只作参考。别的会话说的状态不能全信 [HISTORICAL]。宣布结束之后又被叫醒的评测报 reactivated，必须处理（第 3 节）。

## 第 1 节 环境准备

1. 设置 `EVAL_WORKSPACE`（评测工作区根目录）、`EVAL_DB`（会话数据库；不设用缺省路径）。
2. `skill-optimize doctor` 自检。
3. 旧版评测记录先迁移：`skill-optimize migrate-v4`。迁移先原样备份成 `<记录>.v3.bak`；旧记录缺的新事实写 unknown（实际流程、封顶集合、基准来源）或标 historical（不能当目标和基准证据），不默认有效。v3 及更早的记录只能读（status / show 照常，不写回、不自动迁移），任何写命令遇到旧记录都拒绝；读到更高版本直接拒绝（先升级程序）。
4. 接管协调权：`skill-optimize takeover --session <本会话id> --user-ruling "<用户裁决原文>"`（协调写者规则见 references/goal-and-iterations.md）。
5. 配评分用的模型，配一次即可：`skill-optimize config --scorer-model <模型>`。
6. 建分类基准：`baseline init`，规则见 references/cost.md。
7. 设优化目标：`goal set`，见 references/goal-and-iterations.md。
8. 评测记录损坏或被手改：`init --repair` 从上一版备份（.bak）恢复；确认当前内容无误后重算校验码用 `init --resign`。不手改评测记录 [HISTORICAL]：检查拦住了又没有正当办法通过，按程序缺陷处理，记录不动，先修程序。

## 第 2 节 每小时定时检查

1. 跑 `skill-optimize status`。`summary.normal` 是 true：只回一行结论，结束。false：按清单逐条处理，处理完重跑一次确认。

   | 清单 | 含义 | 去哪处理 |
   |---|---|---|
   | `actionable` | 需要处理的评测 | 第 3 节的表 |
   | `finishedAwaitingClose` | 已跑完，等着确认结束 | 第 5 节 |
   | `overBaseline`、`over120` | 耗时或 token 超线 | references/cost.md |
   | `unhandledEvents` | 监控记下的超基准事件 | 本节「事件处置」 |
   | `stopping` | 终止流程进行中 | references/termination.md |
   | `abortedNeedAnalysis` | 终止完成的评测还没做分析 | references/termination.md |
   | `reactivated` | 宣布结束之后又被叫醒 | 第 3 节 |

2. 事件处置 [MANDATORY]：监控记下的每条未处理事件（handled=false）由协调者处置并登记结果：
   `skill-optimize event handle <评测名> <事件id> --note "<处理结果>"`。
   事件不存在或已经处理过时命令拒绝。处置之后它不再出现在 unhandledEvents 里，事件记录本身保留。
3. 跑 `skill-optimize doctor --session <本会话id>`。它提示没有额度等待任务而当前额度紧张时，按 quota-wait 技能挂一个。
4. 检查评分目录有没有新提交：`git -C <评测工作区>/rubric log -1`，与 `lastSeenRubricCommit` 比较，两次检查之间的每个新提交都要处理；处理完用 `skill-optimize config --last-seen-scoring-commit <提交号>` 更新。
5. 定时检查不新建评测，不改技能版本，不重复已经做过的事。

## 第 3 节 判断在跑评测的状态

现状只看 `skill-optimize status` 的输出。

| 程序判断的结果 | 含义 | 怎么处理 |
|---|---|---|
| running、preparing、active-recent | 在跑，包括几分钟没有动静的思考间隙 | 不打扰。是否真的停下，用 zsession-wait 判断 |
| queued-input | 有排着队还没送到的消息 | `verify-delivery` 核对。是不该再发的消息，按第 6 节先打断撤回，再发更正 |
| finished、finished-bare | 已跑完，等着确认结束 | 第 5 节 |
| finished-outcome-… | 结束检查通过了，但会话的结果不是 completed | 不能评分。查会话为什么是 interrupted 或 error：让它接着跑（第 6 节），或者 `exclude <评测名> --note "<原因>"` |
| blocked | 技能最后的检查判定需要用户处理 | 按 `needsUser` 的内容处理，修好后按技能的规则重跑。用 `set <评测名> --needs-user ""` 清除 |
| interrupted | 会话被打断，没有做完 | 让同一个会话接着跑（第 6 节），不新建会话 |
| idle | 没有动静，但找不到跑完的证据 | 用 zsession-wait 判断。停了就让它接着跑 |
| scored-active | 已评分的评测又有活动 | 报告用户。评分之后再改，会改变答卷 |
| reactivated | 宣布结束之后，会话又被叫醒 | 中断它，查是什么把它叫醒的（多半是它之前启动的后台命令），用 `set <评测名> --settled "<原因>"` 记下已处理 |
| stopping | 终止流程进行中 | references/termination.md |
| aborted-needs-analysis | 终止完成的评测还没做分析 | references/termination.md |
| closed | 已停用：已评分、已排除、已停用、已被替代 | 不处理 |
| session-not-found、db-missing | 环境问题 | 跑 `skill-optimize doctor`。会话 id 变了就用 `set <评测名> --session <新id>` 更新 |

用户停掉或停用的评测，不让它接着跑：`set <评测名> --status archived --note "<原因>"`。

## 第 4 节 新建评测

前提：有处于 evaluating 的优化回合（references/goal-and-iterations.md）；题目和评分标准没有还没处理的异议（references/benchmark-review.md）。

1. 预检：`skill-optimize verify-dispatch --batch <批次号> --level <a|b|c> --type <bare|core|full>`。三项都通过才行：上一批全部评完；同一批同时在跑的数量不超过上限（`config --parallel-cap <n>`，缺省 3）；这个等级该流程的分类基准已经建立。bare 类型不需要基准。不给 `--level` 就不检查基准。
2. 写评测说明，一句话：这次测什么、技能哪个版本、预期结果是什么。
3. 隔离检查：`node <评测工作区>/rubric/experiment-preflight.mjs --project <评测工作区>`。看输出 JSON 的 `clean` 字段，是 true 才算通过。记忆目录可写时它只提示、退出码仍是 0，所以不能只看退出码。
4. 建评测工作目录：`<评测工作区>/scripts/start-eval.sh <评测名>`。这是唯一入口。
5. 登记：`skill-optimize add <评测名> --level a|b|c --type bare|core|full --batch <批次号> --host-model <模型> --brief "<评测说明>" --iteration <回合>`。非 bare 评测必须绑 evaluating 的回合，程序这时从回合候选提交物化独立技能快照（规则见 references/goal-and-iterations.md）。技能类型登记之后不改 [HISTORICAL]；按 core 启动、中途转 full 的事实用 `set <评测名> --note "中途转 full"` 记下，分析时单独列出。bare 评测不绑回合、不物化快照。
6. 生成提示词：`skill-optimize prompt <评测名>`。提示词引用固定快照，不引用安装目录。用 CreateSession 建评测会话：带 `skill-optimize-eval=true` 标记，模型和 goal.benchmarkModel 一致，首条消息就是这段提示词（guard 检查见 references/hooks.md）。project 里要带 `sourceServerId`。建好后给会话改名：`STEP5-<级别>-<月日>-R<序号>-<技能标识>`，序号接现有最大序号往后排。
7. 回填会话 id 并启动：`skill-optimize set <评测名> --session <会话id>`，再 `skill-optimize dispatch <评测名>`。检查通过才改成已启动，同时存下这条评测自己的基准快照。
8. 评测会话第一条回复入库后做两项核对。`node <评测工作区>/rubric/experiment-preflight.mjs --session <会话id>`，`clean` 是 false 就立即停掉重跑。带技能的评测，`skill-optimize status` 里的 `childCount` 要大于 0。
9. 给这个评测挂两个后台任务：zsession-wait 等它停下；`skill-optimize watch <评测名>` 等它跑完或超线（references/cost.md）。

批次规则 [HISTORICAL]：上一批没评完不启动下一批；同批并行不超上限；没配基准的等级不能新建这个等级的评测（bare 不受限）。评测会话正忙时，一轮只发一条消息。

## 第 5 节 确认评测结束，然后评分

1. 确认结束：`skill-optimize close <评测名>`。程序检查通过才把状态改成已结束，并把耗时和 token 记进评测记录，按结束检查结果文件登记实际流程（actualPath）。检查项：
   - 一段时间没有活动（缺省 180 秒）；评测会话和它派出的全部子会话没有在途工具、评分流程、排队消息。
   - 结束检查结果文件通过：`.run/finish.json` 或 `.run/harvest.json` 任一；会话的结果是 completed。
   - 评测的工作目录里 git 没有未提交的改动。
   - 技能快照内容和 add 时一致（重算校验码）。快照在评测期间变过：close 直接判定这次评测无效（标记排除、阻止评分），没有人工放行入口。
   - 根会话实际模型和登记的宿主模型一致；配置了 goal.benchmarkSubagent 时，子会话出现的模型集合要覆盖这些目标模型（查不到模型数据按未核实拦下）。

   检查不过：评测记录不变，按程序提示逐条处理；检查本身有问题、又没有正当办法通过，按程序缺陷处理（第 7 节）。按 core 启动、确认转 full 的评测，程序提示 chainUpgrade，升级前已成立的超线事实保留。
2. 评分前检查：`skill-optimize score-ready <评测名> …`。同批次、同等级、同技能类型的几个评测合成一份评分清单，清单名缺省「批次号-等级」。程序打印接下来要跑的四步命令。
   - 评分流程正在跑：确认要并行时加 `--allow-parallel <理由>`；否则等它跑完。
   - 清单已存在：确实是上一次失败、没有评分记录的重跑才加 `--force`，重跑前核对匿名评分目录里有没有残留。
   - 没配评分模型会被拦：`config --scorer-model <模型>`。
3. 按打印的四步执行：生成清单、validate、preflight（看 JSON 的 `clean` 字段）、CreateWorkflow。CreateWorkflow 路径是 `<评测工作区>/rubric/.zcode/workflows/skill-optimization-round.dwf.ts`，参数和输出一致。匿名评分目录不要提前建。
4. 从生成清单到评分流程结束，不改评分目录；别人留下的未提交改动也不提交。清单里记着评分目录的提交号，评分程序启动时会核对，对不上就拒绝运行。
5. 评分流程结束后提交评分记录：只暂存这一批的文件。然后 `skill-optimize set <评测名> --status scored --score <分数> --note "<要点>"`，并登记评分证据：`--caps "<json数组>"`（没有封顶写 `[]`）、`--score-manifest <路径>`、`--score-commit <提交>`、`--score-hash <校验码>`。输出里有 `belowBaseline` 时按 references/cost.md 处理。
6. 汇报：分数、墙钟耗时、净耗时、输出 token、输入 token、请求数，以及和基准快照的比较结果。

## 第 6 节 评测停住、发消息、让它接着跑

- 让它接着跑，就是给同一个会话发消息（SendToSession）。报找不到会话，先 OpenSession 再发，不新建会话。换了会话 id，用 `set <评测名> --session <新id>` 追加。
- 发完消息跑 `skill-optimize verify-delivery <评测名>`，`queuePending` 是 0 才算送到。再读评测会话收到消息之后的回复，确认它照做了，才能说「已送到」「已更正」。消息排进队列不算送到 [HISTORICAL]。
- 要立刻生效的更正：先打断评测会话当前这一轮，再发。发完仍要核对送达。评测结束之前，队列里不能留消息；打断会话会撤回还没送到的输入。
- 要求评测收尾或停止时（超时终止也算）：只用 InterruptSession 打断当前轮，不发任何消息。SendToSession 在忙会话上只排队，不能用于终止。executionId 的取法：对该会话最近一次 CreateSession 或 SendToSession 返回的 operation，用 WaitSessions（timeoutMs 5000 左右）查询——超时返回的 operations 里带 executionId；不要只查 ListSessions，它不报 executionId。会话没有在途轮次时不需要打断。

## 第 7 节 托管与不可逆动作

- 托管下不停下来问 [HISTORICAL]：用户授权托管后，主会话自己决定并执行，只汇报三样：选了什么、依据是什么、怎么撤回。只停三类事：改目标、不可逆删除、变更范围。大改留一份说明给用户事后核查。
- 不可逆动作先说明 [HISTORICAL]：`set --status archived` 和 `exclude` 必须带 `--note <原因>`；删除或覆盖之前先列清单，做完逐项报告结果。

## 第 8 节 改本技能自己

- 改动本身走优化回合（references/goal-and-iterations.md）；hook 与提交前检查见 references/hooks.md。
- 改了程序必须跑全部测试 [HISTORICAL]：`node --test scripts/tests/skill-optimize-loop.test.mjs`；改了检查逻辑必须同步改测试。
- 文档只写当前有效的规则和操作步骤：不写来龙去脉，不写「原来怎样、因为什么问题、改成了什么」。
- 文档和程序提示文字改完，跑用语扫描，命中的逐条改：`python3 ~/.agents/skills/meta-words-guidance/scripts/word-scan.py <本技能目录>`。
- 技能的定位变了，同步改仓库根目录的 `README.md` 和 `README.en.md`。
- 程序检查本身有问题：评测记录不动，先修程序。
