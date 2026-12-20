// 规格入口之一（D2 固定文件名 layers.mjs）：层级、任务根、禁改路径、设计锁定文件的唯一修改点——
// 每类事实只有一个入口（G3），改层级、改范围都只改本文件。
// 为什么用 .mjs 不用 JSON：小决策写注释（G10），JSON 没有注释；.mjs 不受任务仓 package.json 的 type 影响。
// 为什么注释只写「为什么」和「怎么填」：结构是什么由字段名自解释；开发期新增解释性注释会被门禁拦截（G8/G9）。
// 用法：整份拷进任务仓 <specDir>/layers.mjs，按各处提示替换样例值；样例值（contract、registry 等）不得原样留在正式规格里。
// 样例是三层（full 档形态：层数 ≥ 3 即达 full 阈值）；core 任务删到两层再填，否则 root 按 E10 红。

export const layers = [
  // 层序 = 执行顺序（G4 纯层序遍历，无图调度无跨层抢跑）；同层节点并发。
  // 首层是契约/主干产物，领域流程层在后——与 tests.mjs 的 case 登记顺序同构（G12）。
  [
    {
      // id 全局唯一：同层并发、跨层承接、覆盖核对都按 id 定位；重复 id 在 root 直接红。
      id: "contract",
      // goal 是父目标引用：本节点的 goal 写「定什么契约」；下层节点的 goal 须写「承接 contract…」——
      // 层覆盖核对（C2）按 goal 文本是否引用上层 id 判「父目标无承接 / 子节点无来源」。
      goal: "定契约：供 registry 与 bridge 承接的接口与错误语义",
      // writes 是写入范围 glob：实现代理只许改命中文件，范围核对按它裁剪。
      writes: ["src/contract/**"],
      // 资源键：同键的节点与 case 不并跑（共享状态串行化）；没有共享状态删掉该字段。
      resources: ["fs"],
      // 本节点关联的单测文件（相对任务仓根）；没有关联单测删掉该字段。
      tests: ["test/contract.test.mjs"],
      // 未实现标记：执行期显式报出且不计通过（C3）——实现填满后必须删除这行，残留即验收不通过。
      status: "notImplemented",
      // 来源：run/intent.json 的消息标识——锁事实来源，目标攻击按它回对用户原话。
      sourceRefs: ["intent-01"],
    },
  ],
  [
    // 简写形态：只有 id 与 goal 是必填字段，其余按需添加。
    { id: "registry", goal: "承接 contract：注册表实现", writes: ["src/registry/**"] },
    { id: "bridge", goal: "承接 contract：桥接层实现", writes: ["src/bridge/**"] },
  ],
  [
    // 同层多个上游都可承接：goal 同时引用 registry 与 bridge（两个上游都必须有下层引用，C2）。
    { id: "bench", goal: "承接 registry 与 bridge：基准与层末真实集成", writes: ["src/bench/**"] },
  ],
];

// 任务根（G11）：改动范围的前缀白名单，相对任务仓 worktree 根；规格目录自动计入，不必重复声明。
// 条目按路径段比较——写 "src/" 而不是 "src"，且 "srcx/" 不会被 "src/" 误匹配。
export const taskRoots = ["src/", "test/"];

// 禁改路径：条目 = 文件或目录（目录含其下全部文件）；任务根与禁改路径的交集必须是空集。
export const forbiddenPaths = ["vendor/"];

// 设计锁定文件 glob：root 时刻逐文件哈希冻结，之后改动 = 骨架变化，须重跑 root。
// 每条 glob 必须命中至少 1 个文件（拼错路径或目录已搬移 = root 红并点名该条）；
// 任务没有设计锁定文件时写空数组——core 允许空，full 档位红（full 的契约漂移检查没有对象）。
export const lockedGlobs = ["src/contract/*.mjs"];

// 全局来源：整份规格对应的 intent 消息标识；节点级来源写在各节点的 sourceRefs 里。
export const sourceRefs = ["intent-01"];
