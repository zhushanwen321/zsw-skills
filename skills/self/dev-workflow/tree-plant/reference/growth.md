# 阶段卡：生长（主干 → 长枝 ×N → 长叶）

本阶段的输入：root 基线、acceptance case 表、任务根与禁改路径清单。产物：`{root,trunk,branch-<枝名>,leaf}.json`、维度取值 `.run/xvalidate-dims.json` 与对手派发产物 `.run/adversary-dims.json`（full 流程）。门禁契约：`trunk` / `branch --name <枝名>` / `leaf`（`explain <门禁>` 给出检查项清单）。

## 主干成长（trunk）

测试驱动开发最小原型——**先写测试**（单测入口：package.json `scripts.test`，或 `.tree-plant.json` 的 `testCommand` 覆盖，非 Node 项目用后者）；交付面含 TypeScript 时类型检查也须绿（`typecheckCommand` 可覆盖，缺省 `npx --no-install tsc --noEmit`）。主干 = 交付包在真实宿主上跑通的第一条端到端路径（acceptance.md 里标 trunk 的 case），禁止 mock 顶替。

- **测试命令形态**（M6）：`testCommand` 与 `typecheckCommand` 列出两个及以上具体测试文件路径即被拒——手工清单不会自动纳入新测试文件（实证：清单漏列 5 个测试文件，从未进过回归）；用全量入口、目录或通配。超时独立配置：`testTimeoutMs`（未配回落 `caseTimeoutMs`）。
- 范围核对：改动 ⊆ 任务根、未触碰禁改路径（共用 root 基线；运行配置、运行目录、.gitignore、登记清单文件自动在根内）。
- 跑 `trunk`；通过后执行**主干验收点**（见 reference/ground.md——用户在场等确认再长枝，授权托管只落证据）。

## 长枝（branch）

一枝一目标补功能细节，case 实机跑通（`branch --name 枝名`）；契约新面与高风险枝先行。全部枝共用 root 基线与任务根——**可并行开发**，互不锁范围；枝间不串改由主干 case 回归承担（leaf 与 harvest 全量回归）。合并上游改动不计入范围（first-parent）；冲突解决里改了什么由完成证明按合并提交列出供人复核。

主路径正确性必需的边界情形随所在枝交付；长叶只承接可延后的加固（显式不做表不接收已知功能缺陷的登记）。

## 长叶（leaf）

补异常处理、兜底、边界条件；补单测。兜底只能降低功能，不得把失败的结果当成有效输入——失败即拒绝并报错，除非有显式降级依据；安全依据（开关、基线、快照、清单这类后续动作安全性所依赖的依据）读取或建立失败时静默当空值继续 = 破坏性降级（缺陷检查清单 5 的检查项 4 攻击此点）。

**case 表的两个可选列（长叶期排程用）**：
- **资源**：case 依赖的独占资源键（数据库、端口、应用实例、外部账号），逗号分隔——执行器按资源键串行，共享同一资源的 case 不并跑（实证：攻击者杀开发实例让 leaf 假红，标独占治不了病因）；「独占」仍是运行期无其他 case 的强约束。
- **副作用**：标「触发外部动作」的 case，终裁重跑沿用最近一次通过记录并在完成证明标注，或要求 case 自带幂等保护。

**长叶期为维度交叉写取值 + 派对手派发**（full 流程；细节见 reference/xvalidate.md）：设计表每条保护行落两组维度取值进 `.run/xvalidate-dims.json`，同时派「对手派发」（point=`adversary-dims`）。跑 `leaf`（单测绿 + 全部 case 回归绿）。

## 阶段并行出口

修剪攻击可在全部枝提交后开始（不必等 leaf）；维度交叉在修剪修复与定向复审完成后跑一次（见 SKILL.md 门禁依赖表）。**不得为避开某环节而主动延迟门禁执行**（历史实证：宿主为避开 D4 读码主动后置 xvalidate，首次调用即被收尾打断，全场无结果）。
