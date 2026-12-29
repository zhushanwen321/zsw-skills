# ADR-015：仓库 node-shim 类型桩冻结，缺声明的 API 用等价写法替代

状态：已裁决（lib 注释迁移落档）。

关联裁决：ADR-003（注释绝对零，`@ts-ignore` 行的 why 进本 ADR）。

## 背景

本仓以 `tsconfig.json` 的 checkJs 做类型检查，Node API 的类型来自仓内自带的类型桩（node-shim）而不是 `@types/node`。类型桩只声明了部分 API，且属既有文件冻结范围；改桩会让类型的覆盖范围随 Node 版本漂移。

## 决策

1. 类型桩（`types/node-shim.d.ts`）不改：缺声明的 API 用等价写法替代，不用改桩换取通过。
2. 已知替代口径：`hash.update` 只声明单参形态，utf8 走 Node 默认编码；临时文件后缀的唯一性用单调计数器加时间戳，不用未声明的 `process.pid`；`node:module`（createRequire）与全局 URL 这类缺口用 `@ts-ignore` 标注，并在同行写 why 指向本 ADR（该指令行本身不入三类白名单，why 与指令合并成一行）。

## 后果

类型桩是冻结文件；新代码先看桩声明的 API 清单再选 API，缺声明处的 why 集中在一条 ADR 里。落点：`lib/languages/js-ts.mjs`、`lib/candidate-cleaner.mjs`、`lib/gates/shared-b2.mjs`、`lib/gates/shared-b3.mjs`。
