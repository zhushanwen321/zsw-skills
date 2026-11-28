# 阶段卡：门禁与 CLI（配置字段、命令、case 行格式）

在任务仓库根目录运行。每个命令：跑该阶段检查 → 写运行目录下 `<阶段>.json`（内嵌内容哈希，手改即被后续阶段拒绝）→ 失败时给出可操作的修复提示，退出码 1；失败时另把全部失败项写 `<阶段>.problems.json` 并在结论行之后逐项完整打印。

```
node ~/.agents/skills/tree-plant/tree-plant.mjs <root|trunk|branch|leaf|prune|xvalidate|harvest|finish|status|explain>
  [--name 枝名] [--run 运行名] [--revision 修订原因]
```

- full 流程阶段顺序：root → trunk → branch×N → leaf → prune → xvalidate → harvest；core 流程终点：`finish`（不依赖 full 流程产物）。
- `status`：只读——列出每道 gate 的记录相对当前 HEAD 与文档哈希是否仍有效、失效原因、下一步命令；提示 ABORTED 标记在场。
- `explain <门禁>`：打印该门禁的检查项、输入格式、产物、常见失败——不必读源码就知道 gate 查什么。
- 启动前置：运行目录有 `ABORTED` 标记 = 拒跑；文档目标路径被非 tree-plant 文件占用 = 报错提示改 `docsDir`。

## 配置字段（.tree-plant.json；具名运行在 .tree-plant/<名>.json）

| 字段 | 含义 |
|---|---|
| `testCommand` | 单测入口；缺省读 package.json `scripts.test`；禁止列出两个以上具体测试文件（手工清单不自动纳入新文件） |
| `typecheckCommand` | 类型检查入口；缺省交付面含 .ts 时 `npx --no-install tsc --noEmit` |
| `docsDir` | 文档目录，缺省 `docs`；目标路径被占用时报错提示改这里 |
| `ignoreChangedPaths` | 显式登记非本任务在途文件（gitignore 风格模式），清洁度检查过滤 |
| `subagentRoles` | `{ deepReview, points, executor }`——deepReview 必配（未配置 root 与终裁 = 红） |
| `caseConcurrency` | 实机 case 与变异基线预检的并发度：不写或 `"auto"` = 自适应（1–3），整数固定，`1` 串行 |
| `caseTimeoutMs` | 单条 case 超时（毫秒，缺省 300000）；验收表「超时」列按 case 覆盖 |
| `testTimeoutMs` | 测试套件与类型检查的超时；未配回落 `caseTimeoutMs` |
| `upstream` | 上游分支（协议层记录，供合并场景对照） |
| `evidenceRoots` | 别名 → 仓库相对路径；证据引用 `@别名/路径:行号` 按它解析 |
| `designApproved` | 已批准设计文档路径；配置后 D1 跳过方案对比（见 reference/ground.md） |
| `chain` | 流程档位声明（`core` / `full`）；协议层字段，宿主按 SKILL.md 流程选择裁决 |

## acceptance case 行格式

`| 编号 | 场景 | 命令 | 预期 | 关联 | 并发约束 | 形态 | 超时 | 资源 | 副作用 |`（后五列可选）。数据行单元格数须与表头一致（不一致即红并指出首个错位行——列错位会让可选列整列静默失效）。预期用分号分隔：`exit:0`（缺省）、`contains:子串`、`not-contains:子串`。

- **形态**：`真机`（缺省）= 直跑真实宿主探针/真实二进制；`轻量` = 进程内驱动/静态扫描/拦截器——判定必须读对外可观察事实，mock 内部实现禁止（单测 runner 名精确匹配被拒；单测属 testCommand）。trunk 行形态约束分流程：full 流程 trunk 行全部真机不可退让；core 流程 finish 至少一条 trunk 行真机。回归重跑按登记形态执行；harvest/finish 终裁对全部 case 各重跑一次（副作用 case 沿用最近通过记录）。
- **并发约束**：前置 case 编号（须同关联列）或 `独占`（运行期间没有其他 case 在跑），可都写；不填 = 与其他 case 同时运行。并发下未通过的 case 自动独占复验——单独重跑通过即判通过，照提示补 `独占` 或前置。
- **超时**：毫秒整数，按 case 覆盖 `caseTimeoutMs`。
- **资源**：独占资源键（数据库/端口/应用实例/外部账号）——共享同一键的 case 串行。
- **副作用**：标「触发外部动作」的 case 终裁沿用最近通过记录，不重跑。

## 终裁与交付物

- `harvest`（full 流程终点）：四文档哈希比对 + root 静态复检 + 全部 case 终态重跑 + 清洁度按任务根 + 文档引用路径入库检查 + 编号对照检查 + 深评降级登记结构校验。终态两值 delivered / blocked-needs-user。
- `finish`（core 流程终点）：acceptance 全 case 按登记形态重跑（trunk 形态约束 = 至少一条真机）+ 清洁度 + 文档引用路径入库 + 降级登记校验。
- **完成证明**（文档目录下的 `delivery.md`）：终裁通过才写入、随交付物入库，未通过时结果只在运行目录。内容：终态 / 全 case 重跑表 / 任务根与禁改清单核对 / 验收修订（有修订时）/ 合并提交文件清单（有合并时，只列不判）/ 人工验收点（设计声明了人工验收点时）/ 修剪发现摘要与编号对照（full 流程）/ 机器变异未验证（有未验证条目时）/ git status 清洁快照。内容不含生成时间——重跑终裁逐字节相同，且它自身不计入清洁度判定。
- **结束报告**：`.run/report.md`——逐 case 结果（含未执行原因与副作用沿用标注）、修剪发现、残余风险、人工验收点、合并提交文件清单、交付文件清单、case 输出索引、提交记录。

## 超时预算纪律

宿主对 prune/harvest/xvalidate 门禁显式给足超时预算（prune ≥30 分钟、harvest 按 case 数给足、xvalidate 网格自带规模动态硬顶）；机器变异段 540 秒总预算（`TP_MUTATION_TOTAL_TIMEOUT_MS` 可调），报「预算到点」时按建议值设环境变量重跑，预计超过前台上限改后台运行；**禁止用分钟级 timeout 包裹门禁后重复重跑**（历史实证：白耗 19 分钟且该场无终态不可评分）。
