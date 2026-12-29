# ADR-004：语言适配层——JS/TS 首发并留接口

状态：已裁决（0.16「代码即设计」终版，2026-12-29）。

关联裁决：规格 §7.1 第 2 条（暂时仅支持 JS 和 TS，但留好接口，未来支持其他语言）；P2-01（语言事实的位置限制）、P1-11（配置单值化）。

## 背景

协议的扫描、类型检查、测试收集、符号重命名、模型提取全部依赖语言细节；不设隔离层则每条协议规则都被具体语言后缀污染，扩语言 = 全文改。

## 决策

1. 通用协议步骤与判据不绑定具体语言；语言事实只允许出现在三处——适配层契约节、js-ts 适配器附录、对应合同测试。协议通用节只用「语言适配层给出的……」引用。
2. 适配层契约定数 14 个成员：id、sourceGlobs、commentSyntax、notImplementedPattern、candidateSuffixPattern、renameSymbol、runtimeHelperPath、typecheckCommand、testRunners、testSelectCommand、parseTestReport、referenceGraph、extractDomainModel、buildStructureRep。
3. 首发只允许一个适配器：SkillConfig.languageType 从数组改为单值字符串 "js-ts"，新增 testRunner 字符串（值域由适配层 testRunners 核）；单选命令由 testSelectCommand 生成，不从 testCommand 手拼。
4. 新增语言 = 实现新适配器并通过同构合同测试，协议文本零改动。

## 后果

每种语言的扫描器零误报须以正反例样本证明（I1.15）；未在 testRunners 声明的 runner = 配置门禁红。
