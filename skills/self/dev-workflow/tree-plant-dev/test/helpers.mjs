// 测试临时环境：在系统临时目录搭最小规格目录与临时 git 仓库，调用方用完删除——不写仓库工作区、不碰 scripts/tests/。
// 规格入口只有一个目录两个固定名文件（D2），所以按固定名写入。

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const VALID_LAYERS = `export const layers = [
  [
    { id: "contract", goal: "契约先行", writes: ["src/contract/**"], resources: ["fs"], status: "notImplemented" },
  ],
  [
    { id: "registry", goal: "承接 contract", writes: ["src/registry/**"], tests: ["test/registry.test.mjs"] },
    { id: "bridge", goal: "承接 contract", status: "notImplemented" },
  ],
  [
    { id: "bench", goal: "承接 registry 与 bridge", sourceRefs: ["intent-01"] },
  ],
];
export const taskRoots = ["src/"];
export const forbiddenPaths = ["vendor/"];
export const lockedGlobs = [];
export const sourceRefs = ["intent-01"];
`;

export const VALID_TESTS = `export const testGlobs = ["test/**"];
export const cases = [
  { id: "C1", 场景: "回放", 命令: "node probe/replay.mjs", 预期: "exit:0", 预算wall: 5000, 预算cpu: "unknown", 超时: 60000, 关联层: "contract" },
  { id: "C2", 命令: "node probe/other.mjs", 形态: "轻量", 资源: ["tmpdir"], 关联层: "registry" },
];
`;

/** 建一个带合法规格的临时 specDir；files 可整体覆盖或追加文件 */
export function makeSpecDir(files = { "layers.mjs": VALID_LAYERS, "tests.mjs": VALID_TESTS }) {
  const root = mkdtempSync(join(tmpdir(), "tp-dev-spec-"));
  const specDir = join(root, "spec");
  mkdirSync(specDir, { recursive: true });
  for (const [name, content] of Object.entries(files)) writeFileSync(join(specDir, name), content);
  return { root, specDir };
}

export function cleanup(root) {
  rmSync(root, { recursive: true, force: true });
}

/** 临时 git 仓库（glob 枚举测试用）：偶数序文件 git add（已跟踪）、奇数序保持未跟踪、ignored 全部
 *  进 .gitignore——git 枚举的三条路（-c 已跟踪 / -o 未跟踪 / --exclude-standard 排除）各要有样本可断言。 */
export function makeGitRepo({ files = {}, ignored = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "tp-dev-git-"));
  execFileSync("git", ["init", "-q"], { cwd: root });
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
  if (ignored.length > 0) writeFileSync(join(root, ".gitignore"), `${ignored.join("\n")}\n`);
  const rels = Object.keys(files);
  for (const rel of rels.filter((_, i) => i % 2 === 0)) execFileSync("git", ["add", rel], { cwd: root });
  return { root, tracked: rels.filter((_, i) => i % 2 === 0), untracked: rels.filter((_, i) => i % 2 === 1), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
