# 定量诊断工具箱

> 配合 SKILL.md 场景 C / D 使用。判据（什么算垃圾测试）见 junk-patterns.md；本文件是扫描与测量的工具：弱断言密度、变异测试体检。慢测试的耗时定位与优化见 duration-optimization.md。

## 弱断言密度扫描

```
grep -rc "toBeDefined\|toBeTruthy\|toBeFalsy" <测试目录>/ | sort -t: -k2 -rn
```

`toBeDefined` 数量是套件腐化的头号指标。某文件出现 20+ 个，几乎可以确定是"写了测试但没测任何东西"——覆盖率好看，但 mutation 100% 存活，删掉被测逻辑照样绿。

**治理**：逐个问"改成错的实现它会红吗？"不会红的按判据处理（改强断言或删除，见 junk-patterns.md）。

层错位与慢的判别（集成测试测纯逻辑、每用例重建 setup）见 test-layering.md「用错层的代价」。

## 变异测试（mutation testing）：凑数的客观裁判

覆盖率能骗（一个 `toBeDefined` 让行覆盖达 100%），变异骗不了。

**原理**：工具自动把生产代码做微小变异——`+`→`-`、`>=`→`>`、`<`→`<=`、删一行、改布尔常量。每个变异跑一遍测试套件：

- 变异后测试红了 = **mutant 被杀死**（测试有效）
- 变异后测试仍绿 = **mutant 存活**（测试对这个分支是凑数的）

**mutation score = 杀死 / 总变异**。低于 60% 的文件就是凑数重灾区。

**何时跑**：一次性诊断，不改代码。报告会精确指出"哪些测试存活了 mutant"——比凭感觉清理准得多。日常不跑（慢），作为体检或战役模式（test-audit-workflow.md）开始前的基线测量。

```bash
# Node/TS 项目示例（Stryker；其他栈用等价变异测试工具）
npx stryker init
npx stryker run --mutate "src/core/**/*.ts"
# 报告在 reports/mutation/，按文件看存活 mutant
```

单契约级的验证不依赖工具：手工最小变异探针（改坏生产代码一处 → 跑保留者必须红 → 还原），操作序列见 test-audit-workflow.md 步骤 6。

## 慢测试

慢测试的耗时定位（逐用例计时、固定成本表）、优化手段、验收清单与真实案例见 duration-optimization.md。
