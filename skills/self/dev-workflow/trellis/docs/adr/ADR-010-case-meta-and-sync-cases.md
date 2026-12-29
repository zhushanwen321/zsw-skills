# ADR-010：case 记录唯一生成链 = CASE_META + sync-cases

状态：已裁决（0.16「代码即设计」终版，2026-12-29）。

关联裁决：规格 §7.1 第 13 条（case 定位与改动处圈定配套）；P0-08（字段一个不猜，接通 runCase）。

## 背景

case 记录的必填字段曾有多个来源，部分依赖源码注释标记；注释绝对零（ADR-003）后注释来源失联，字段必须改挂到静态可读的源码事实上。

## 决策

1. 元数据形态：测试文件旁（或顶部）导出纯对象字面量常量 CASE_META；键 = 永久 caseId（UUID，机器生成不改值），每项含 file（测试文件相对路径）、test（测试标题，可带 [@c:<id>] 候选段）、scope（节点内 / 跨节点 / 端到端）、requirementIds（每 case ≥ 1 条）。静态 AST 直读，不执行测试代码、不依赖注释。
2. 唯一生成入口 = CLI `trellis sync-cases`：7i 后首次执行、7g 改骨架后重跑、9a 机器判据前必跑；组装 9 个必填字段后由宿主落盘，只有 CLI 落盘。command 由适配层 testSelectCommand 生成并经试跑验证可选中（设计期允许预期红，不允许零收集）；estimatedMs 取耗时协商终审认可值，缺则红；scope 声明与机器一致性核（引用闭包）不符 = 红。
3. 候选共存期：case 记录主键 = (candidateId, caseId) 复合键；runCase 增加可选参数 --candidate，不传且同 caseId 有多候选记录时列候选报错，不默认猜。
4. 候选清理后：重跑 sync-cases，只保留选中候选的元数据项，写出主键为纯 caseId 的正式记录（状态重新从已登记起步，9a 放行）；落选候选记录留档，不占活跃集合。

## 后果

case.json schema 同步改：caseIdMarker 语义更新为「case 元数据的机器定位键」；每条已接住需求 ≥ 1 case、每条 case ≥ 1 需求双向核对不变。
