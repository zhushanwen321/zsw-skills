# 操作步骤

## 三种状态词

说一个评测的状态，只用下面三种词，不混用。

- **记录里的状态**：`skill-optimize` 记录的进度，共七种。created 已登记，dispatched 已启动，running 在跑，terminal 已结束，scored 已评分，archived 已停用，superseded 已被新的评测替代。
- **程序判断的结果**：`skill-optimize status` 对每个评测给出的判断，见第 2 节的表。
- **会话的结果**：会话数据库里每个会话的 `last_outcome`，取值 completed、interrupted、error 或空。它在一轮对话结束时更新，不代表整个评测做完了。

## 环境准备

1. 设置两个环境变量：`EVAL_WORKSPACE` 指向评测工作区根目录；`EVAL_DB` 指向会话数据库。
2. 跑 `skill-optimize doctor` 自检。
3. 配置评分用的模型，配一次即可：`skill-optimize config --scorer-model <模型>`。
4. 配置每个等级的耗时和 token 基准，数值见第 7 节。

## 第 0 节 每小时定时检查

1. 跑 `skill-optimize status`。
2. `summary.normal` 是 true：只回一行结论，结束。
3. `summary.normal` 是 false：按 `summary` 里的清单逐条处理。处理完重跑一次 `status` 确认。

   | 清单 | 含义 | 去哪处理 |
   |---|---|---|
   | `actionable` | 需要处理的评测 | 第 2 节的表 |
   | `finishedAwaitingClose` | 已跑完，等着确认结束 | 第 3 节 |
   | `overBaseline`、`over120` | 耗时或 token 超线 | 第 7 节 |
   | `abortedNeedAnalysis` | 超时终止的评测还没做分析 | 第 7 节 |
   | `reactivated` | 宣布结束之后又被叫醒 | 第 2 节 |

4. 跑 `skill-optimize doctor --session <本会话id>`。它提示没有额度等待任务、而当前额度紧张时，按 quota-wait 技能挂一个。
5. 检查评分目录有没有新提交：`git -C <评测工作区>/rubric log -1`。把提交号和评测记录里的 `lastSeenRubricCommit` 比较，两次检查之间的每个新提交都要处理。处理完用 `skill-optimize config --last-seen-scoring-commit <提交号>` 更新记录。
6. 定时检查不新建评测，不改技能版本，不重复已经做过的事。

## 第 1 节 新建评测

前提：优化方向已经定了（第 5、6 节的产出）；题目和评分标准没有还没处理的异议（见 `benchmark-review.md`）。

1. 预检：`skill-optimize verify-dispatch --batch <批次号> --level <a|b|c> --type <bare|core|full>`。三项都通过才行：上一批全部评完；同一批同时在跑的数量不超过上限（`skill-optimize config --parallel-cap <n>`，缺省 3）；这个等级的耗时和 token 基准已经配置。bare 类型不需要基准。不给 `--level` 就不检查基准。
2. 写评测说明，一句话：这次测什么、技能哪个版本、预期结果是什么。
3. 隔离检查：`node <评测工作区>/rubric/experiment-preflight.mjs --project <评测工作区>`。看输出 JSON 的 `clean` 字段，是 true 才算通过。记忆目录可写时它只提示、退出码仍是 0，所以不能只看退出码。
4. 建这个评测的工作目录：`<评测工作区>/scripts/start-eval.sh <评测名>`。这是唯一入口。
5. 登记：`skill-optimize add <评测名> --level a|b|c --type bare|core|full --batch <批次号> --brief "<评测说明>" --host-model <宿主模型>`。程序这时读取技能版本和技能目录最近一次改动的提交号，写进评测记录。技能目录有未提交的改动会被拦，先提交或还原。会话 id 可以先不填。
6. 生成提示词：`skill-optimize prompt <评测名>`。提示词里带着技能版本和提交号。用 CreateSession 建评测会话，模型和 `--host-model` 一致，首条消息就是这段提示词。project 里要带 `sourceServerId`，否则报「不在信任范围」。建好后给会话改名：`STEP5-<级别>-<月日>-R<序号>-<技能标识>`，序号接现有最大序号往后排。
7. 回填会话 id 并启动：`skill-optimize set <评测名> --session <会话id>`，再 `skill-optimize dispatch <评测名>`。检查通过，状态才改成已启动。
8. 评测会话第一条回复入库后，做两项核对。`node <评测工作区>/rubric/experiment-preflight.mjs --session <会话id>`，`clean` 是 false 就立即停掉重跑。带技能的评测，`skill-optimize status` 里的 `childCount` 要大于 0。
9. 给这个评测挂两个后台任务：zsession-wait 等它停下；`skill-optimize watch <评测名>` 等它跑完，或者耗时、token 超线（第 7 节）。

评测会话正忙时，一轮只发一条消息。

## 第 2 节 评测在跑时：判断状态，决定怎么处理

现状只看 `skill-optimize status` 的输出。

| 程序判断的结果 | 含义 | 怎么处理 |
|---|---|---|
| running、preparing、active-recent | 在跑，包括几分钟没有动静的思考间隙 | 不打扰。是否真的停下，用 zsession-wait 判断 |
| queued-input | 有排着队还没送到的消息 | `skill-optimize verify-delivery` 核对。是不该再发的消息，按第 4 节先打断撤回，再发更正 |
| finished、finished-bare | 已跑完，等着确认结束 | 第 3 节 |
| finished-outcome-… | 结束检查通过了，但会话的结果不是 completed | 不能评分。查会话为什么是 interrupted 或 error：让它接着跑（第 4 节），或者 `skill-optimize exclude <评测名> --note "<原因>"` |
| blocked | 技能最后的检查判定需要用户处理 | 按 `needsUser` 的内容处理，修好后按技能的规则重跑。用 `skill-optimize set <评测名> --needs-user ""` 清除 |
| interrupted | 会话被打断，没有做完 | 让同一个会话接着跑（第 4 节），不新建会话 |
| idle | 没有动静，但找不到跑完的证据 | 用 zsession-wait 判断。停了就让它接着跑 |
| scored-active | 已评分的评测又有活动 | 报告用户。评分之后再改，会改变答卷 |
| reactivated | 宣布结束之后，会话又被叫醒 | 中断它，查是什么把它叫醒的（多半是它之前启动的后台命令），用 `skill-optimize set <评测名> --settled "<原因>"` 记下已处理 |
| aborted-needs-analysis | 超时终止的评测还没做分析 | 第 7 节 |
| closed | 已停用：已评分、已排除、已停用、已被替代 | 不处理 |
| session-not-found、db-missing | 环境问题 | 跑 `skill-optimize doctor`。会话 id 变了就用 `skill-optimize set <评测名> --session <新id>` 更新 |

用户停掉或停用的评测，不让它接着跑。记成 `skill-optimize set <评测名> --status archived --note "<原因>"`。

## 第 3 节 确认评测结束，然后评分

1. 确认结束：`skill-optimize close <评测名>`。程序检查六项，全过才把状态改成已结束，并把这次的耗时和 token 记进评测记录。
   - 没有活动的时间达到要求（缺省 180 秒）。
   - 评测会话和它派出的全部子会话，没有正在运行的工具、评分流程、排队消息。
   - 结束检查结果文件存在并且通过：`.run/finish.json` 或 `.run/harvest.json` 任一。
   - 会话的结果是 completed。
   - 评测的工作目录里 git 没有未提交的改动。
   - 技能内容在评测期间没有变过：技能目录最近一次改动的提交，和登记时一致。

   检查不过：评测记录不变，按程序给的提示逐条处理。检查本身有问题、又没有正当办法通过，按程序缺陷处理：评测记录不动，这个评测先放着，先修程序（第 8 节）。
   技能内容确实变了，并且确认不影响这次的结果（比如只改了文档里的用词）：`skill-optimize close <评测名> --accept-skill-change "<理由>"`。理由记进评测记录。
   按 core 启动、中途转 full 的评测：程序会提示。类型登记不变，用 `skill-optimize set <评测名> --note "中途转 full"` 记下，分析时单独列出。
2. 评分前检查：`skill-optimize score-ready <评测名> <评测名> …`。同一道题、同一技能类型的几个评测合成一份评分清单，清单名是「批次号-等级」。程序打印接下来要跑的四步命令。
   - 评分流程正在跑：评分目录的提交号和清单里记的一样，可以加 `--allow-parallel <理由>` 并行；否则等它跑完。
   - 清单已经存在：确实是上一次失败、没有评分记录的重跑，加 `--force`。重跑前核对匿名评分目录里有没有上次的残留。
   - 没有配置评分用的模型会被拦：`skill-optimize config --scorer-model <模型>`。
3. 按打印出的四步执行：生成清单，validate，preflight（看 JSON 的 `clean` 字段），CreateWorkflow。CreateWorkflow 的路径是 `<评测工作区>/rubric/.zcode/workflows/skill-optimization-round.dwf.ts`，参数和 `score-ready` 的输出一致。匿名评分目录不要提前建。
4. 从生成清单到评分流程结束，不改评分目录。别人留下的未提交改动也不提交。清单里记着评分目录的提交号，评分程序启动时会核对，对不上就拒绝运行。
5. 评分流程结束后提交评分记录：只暂存这一批的文件，包括清单的三个文件、评分 json、这一批的 inputs、round、scan、stats，以及 INDEX 和 registry 的汇总。然后 `skill-optimize set <评测名> --status scored --score <分数> --note "<要点>"`。输出里有 `belowBaseline` 时，按第 7 节下调基准。
6. 汇报六项：分数、净耗时、输出 token、输入 token、请求数，以及有没有超过基准。

## 第 4 节 评测停住、发消息、让它接着跑

- 让它接着跑，就是给同一个会话发消息（SendToSession）。报找不到会话，先 OpenSession 再发。不新建会话。换了会话 id，用 `skill-optimize set <评测名> --session <新id>` 追加。
- 发完消息，跑 `skill-optimize verify-delivery <评测名>`，`queuePending` 是 0 才算送到。再读评测会话收到消息之后的回复，确认它照做了，才能说「已送到」「已更正」。
- 要立刻生效的更正：先打断评测会话当前这一轮，再发。发完仍要核对送达。
- 评测结束之前，队列里不能留消息。打断会话会撤回还没送到的输入。
- 要求评测收尾或停止时（超时终止也算）：只用 InterruptSession 打断当前轮，不发任何消息。SendToSession 在忙会话上只排队，不能用于终止。打断会撤回还没送到的排队输入，所以不需要先「撤回旧消息」。

## 第 5 节 分析扣分原因

- 输入：这一批的全部评分记录，加对照组的数据。被 `skill-optimize exclude` 排除的评测不作为证据，排除的原因写在评测记录的备注里。
- 派 mid 子代理分析。每条结论写明证据出自哪次评测、是哪种情况。主会话抽查文件行号和数字之后才采信。抽查只能证明证据存在，证明不了推断正确。
- 扣分原因分三类：技能流程本身能拦住的、评分标准的问题、模型能力的边界。评分标准和自动检查的问题，不由主会话自己改：派 mid 子代理审查修改，只在评分目录里改，提交由主会话验收后执行，提交了才算数。
- 每次分析，先做复发判断。同一条扣分规则或封顶规则，在「上一版的改动已经核实被执行」的新版本上再次出现，或者评测说明里的预期结果被推翻，就判定「给技能加文字规则」对这个缺陷不起作用。不再加规则，改做下面两步。
  1. 派 mid 子代理跨会话审查。从最早的有关评测起全部查一遍，找同类的问题、原理相同的问题、原则相同的问题。假设已有的分析都可能是错的。把根因和解决方案写进一个临时文件。
  2. 再派 mid 子代理做推倒重来的方案审查。抛开现有的架构和设计，给出最终态最合理的架构，据此决定改动范围。
  两步里都要做两件事：把新发现的扣分路径放到以前的答卷上重跑，分清是「这次新改坏的」还是「原来就有、以前没被查出来」；找一份按规则修补过的答卷，用同一组检查重跑，仍有失败，就作为「加规则修不完」的证据。
- 已经实证的扣分路径，交 mid 子代理做成能自动重跑的检查。下一次新建评测之前，先对上一版的答卷重跑一遍。
- 每一版都写分数和成本的对比：分数变了多少，耗时和 token 变了多少。成本变差，先分析原因再往下推进。
- 单次评测不下结论。每个等级至少 2 到 3 次评测才算有实证。跨技能类型比较，写明类型。
- 分析文档写给事后核查的人看：结论在前，证据在后，每条结论能对回原文。

题目或评分标准本身的问题，走 `benchmark-review.md`。

## 第 6 节 改技能

- 只处理「技能流程本身能拦住」的原因。每一版写成一组能核对的变化，每条变化对应一个预期结果。
- 改动分两类。小改：增删文字规则，增强已有的检查。大改：新增检查程序，新增必填项，改流程步骤，重新设计架构，修上一版引入的问题。
- 两类都不用等用户确认，直接做。大改必须同时留一份说明，给用户事后核查。说明回答六个问题：做什么，改哪些文件，改动多大，为什么能生效，换一道题是否仍然成立，成本和预期。
- 重新设计架构、修上一版引入的问题：先由 mid 子代理出设计，再派 worker 子代理实施。
- 题目领域的解法和对头清单不写进技能。写进去，这道题的评测就失效了。
- 实施派 worker 子代理。主会话验收五项，都过了才提交：技能的测试全部通过；用语扫描 0 处命中；README 中英文两份同步；版本号升一位；提交。
- 评测在跑的时候，被测技能目录的内容不能变，提交的和没提交的改动都算。评测会话读的是工作区里的文件。
- 版本策略：一个技能，两种流程，版本共用。调优期间只跑正在调的题。全部达标之后，把其余的题重跑一遍，哪些题重跑过记在分析文档和评测记录的备注里。

## 第 7 节 耗时和 token

### 规则

每个等级（A、B、C）各有一个基准：带技能、评审子代理正常派出、跑完了的评测里，最小的净耗时、输出 token、输入 token。

一个评测的任何一项超过基准 120%，必须审查超出的部分。超得不合理就必须优化，优化完再启动下一次评测。

### 基准

| 等级 | 净耗时（小时） | 输出 token | 输入 token |
|---|---|---|---|
| A | 3.42 | 1,086,961 | 218,692,226 |
| B | 2.57 | 1,010,371 | 225,583,182 |
| C | 2.35 | 918,030 | 243,080,500 |

配置命令，净耗时用四位小数：

```
skill-optimize config --baseline a=3.4245,1086961,218692226
skill-optimize config --baseline b=2.5708,1010371,225583182
skill-optimize config --baseline c=2.3525,918030,243080500
```

没配基准的等级，不能新建这个等级的评测（bare 类型不受限）。

### 怎么算

- 净耗时：从第一条请求到最后一条请求，扣掉超过 5 分钟的空等，比如等额度恢复。
- 输出 token：模型写出来的部分。输入 token：每次请求发给模型的上下文合计。输入 token 里 99% 以上是缓存读取，单价低，但它反映请求次数和上下文大小的变化。
- `skill-optimize status` 对每个评测给出 `cost`（这四项的值）和 `budget`（三项各自是基准的百分之几）。`budget.level` 有三种：ok，都在基准之内；over-baseline，有一项超过基准；over-120，有一项超过基准 120%。

### 超线了怎么处理

- 超过基准（over-baseline）：派 worker 子代理做耗时构成分析。拆开看每一块占多少：主线、评审子代理、检查程序、测试。查有没有重试循环、挂起、该并行的跑成了串行。给出继续还是终止的建议。
- 超过基准 120%（over-120）：立刻终止。只用 InterruptSession 打断评测会话当前这一轮。executionId 的取法：对该会话最近一次 CreateSession 或 SendToSession 返回的 operation，用 WaitSessions（timeoutMs 设 5000 左右）查询——超时返回的 operations 里带 executionId（status 为 running）；不要只查 ListSessions，它不报 executionId（B sv19 实测：只查 ListSessions 得出「无法打断」的错误结论，实际能打断）。评测会话没有正在执行的轮次时不需要打断，它本来就停着。禁止用 SendToSession 发收尾或停止类消息：忙会话上它只排队不投递，实测排队 25 分钟没送达（B sv19）。打断会留下未完成的产物，这正是预期：立即止损，产物走下面的 abort 分析流程。打断会同时撤回还没送到的排队消息。随后 `skill-optimize abort <评测名> --note "<原因>"`。
- 超时终止的评测不评分，但必须做分析。派 mid 子代理直接分析三个维度各有哪些缺陷：质量、耗时、token。写成文档，`skill-optimize set <评测名> --analysis <文档路径>`。没填分析文档之前，`status` 一直把它列在 `abortedNeedAnalysis` 里。
- 评分之后，这个评测的某一项低于基准，并且它的评审子代理是正常派出的，就下调基准：`skill-optimize config --baseline <级别>=<新值>,<新值>,<新值>`。`set --status scored` 的输出里，`belowBaseline` 列出了低于基准的是哪几项。

### 后台等待任务

- 三个要求：一个评测配一个任务；要报告的条件一成立（跑完、超线），任务立刻结束，宿主会在后台任务结束时通知主会话；提醒不能只写进日志文件。
- 等评测停下用 zsession-wait。等评测跑完或超线用 `skill-optimize watch <评测名>`：后台启动（`run_in_background`），它退出时只输出一行 JSON，`reason` 写明是哪种情况：finished、finished-outcome-…（结束检查通过但会话结果不是 completed）、blocked、interrupted、closed（已被排除或已评分）、aborted-needs-analysis、over-baseline、over-120、watch-timeout。
- 额度用 quota-wait。
- 后台任务结束之后固定做三步：读它的输出，弄清它说明什么，马上行动。目标暂停之后恢复、或者对话被压缩之后，先核对所有在跑任务的真实状态，再汇报。
- zsession-wait 判断错了（评测会话还在跑，它却报宿主程序已死）：带上能复现的证据报告用户，不悄悄换掉。评测是否真的结束，以 `skill-optimize close` 为准。等待可以换成 `skill-optimize watch`。

## 第 8 节 改本技能自己

- 改 `scripts/skill-optimize.mjs`，提交前跑本技能的全部测试：`node --test scripts/tests/skill-optimize-loop.test.mjs`。改了检查逻辑，必须同步改测试。
- 文档只写当前有效的规则和操作步骤。不写来龙去脉，不写「原来怎样、因为什么问题、改成了什么」。
- 文档和程序里的提示文字改完，跑用语扫描，命中的逐条改：`python3 ~/.agents/skills/meta-words-guidance/scripts/word-scan.py <本技能目录>`。
- 技能的定位变了，同步改仓库根目录的 `README.md` 和 `README.en.md`。
- 程序检查本身有问题：评测记录不动，先修程序。
