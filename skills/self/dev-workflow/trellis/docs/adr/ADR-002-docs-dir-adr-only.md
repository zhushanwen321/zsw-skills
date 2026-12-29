# ADR-002：任务仓 docs/ 下只放 adr/

状态：已裁决（0.16「代码即设计」终版，2026-12-29）。

关联裁决：规格 §7.1 第 1、9 条（P1-17 限定「唯一文档」的适用范围）；P1-18（why 编号只认 ADR-NNN）。

## 背景

任务仓曾存设计说明与派生 markdown（docs/0–4），与源码双权威并行，人工维护漂移；用户裁决视图文件放技能产物目录、不放项目目录，随后限定「项目文档唯一可接受形态 = ADR」。

## 决策

1. 任务仓 docs/ 下只允许 adr/，不存设计说明与派生 markdown；根目录 AGENTS.md 与 README 是项目环境事实与操作约束，保留并列入必动文件通道。
2. 检查规则的文件范围 = 任务仓 docs/ 目录（排除 docs/adr/），不扫根目录操作文件。
3. trellis 技能包同口径：docs/ 只留 adr/。docs/1–4 的替代——术语与字段表、类型、状态机表进源码与测试标题；不变量逐条挂测试名（reference/invariant-test-map.json 登记映射）；协议级裁决进技能包 docs/adr/；实现图纸进 COMMANDS 表与 explain 输出；操作序列进 reference/stage-cards.json 与 dispatch-table.json；docs/0 删除。
4. why 注释白名单统一为 `why(ADR-NNN): …`；机器核对应仓的 ADR 文件存在。D / Q / RS 编号随 docs/2 删除而废弃，不再作 why 引用目标。
5. 交付级方案选择写任务仓 docs/adr/，编号格式同为 ADR-NNN；完成证明 ⑨ 引用 ADR 路径。

## 后果

docs/0–4 删除推迟到 0.16 实现稳定的收尾工作包（W13）；删除前实现以新协议测试与表代码为准，不以旧 docs 为准。
