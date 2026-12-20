# frozen-6x：tree-plant 6.x 评测单测（冻结隔离，不进 npm test）

- 两份测试（`tree-plant-fast.test.mjs`、`tree-plant-v1.test.mjs`）针对 6.x CLI 编写——截至提交 8efb0ea 的 `skills/self/dev-workflow/tree-plant/tree-plant.mjs` 与 `tree-plant-cases.mjs`；该 CLI 已随 7.0 转正（提交 9cadbc3）删除，两份测试实跑必红（模块找不到）。
- 保留目的：作 7.0 评测重写的参照。`npm test` 的 glob（`scripts/tests/*.test.mjs`）不含本目录；单独驱动用 `npm run test:tree-plant-6x`（预期仍红，直到按 7.0 形态重写）。
- 依赖仍指回上级目录：技能目录名单源 `scripts/tests/tree-plant-skill-dir.mjs`、git 替身 `scripts/tests/helpers/tree-plant-fake-git.mjs`（本目录内以 `../` 引用）。
