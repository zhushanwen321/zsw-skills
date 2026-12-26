import fs from "node:fs";
import path from "node:path";

/**
 * 常规文件检查（符号链接 / 越界路径一律拒）。
 * @param {string} filePath
 * @returns {{ ok: boolean; problems: string[] }}
 */
export function regularFileCheck(filePath) {
  /** @type {string[]} */
  const problems = [];
  const absolutePath = path.resolve(filePath);
  const repoRoot = path.resolve(process.cwd());
  if (absolutePath !== repoRoot && !absolutePath.startsWith(repoRoot + path.sep)) {
    problems.push("越界路径拒绝：" + filePath + "；恢复动作：提供任务仓内路径");
    return { ok: false, problems };
  }
  let stats;
  try {
    stats = fs.lstatSync(filePath);
  } catch (error) {
    problems.push("文件不可读：" + filePath + "（" + String(error) + "）；恢复动作：确认文件存在且本进程有读权限");
    return { ok: false, problems };
  }
  if (stats.isSymbolicLink()) {
    problems.push("符号链接拒绝：" + filePath + "；恢复动作：改用解析后的真实文件路径");
  } else if (!stats.isFile()) {
    problems.push("非普通文件拒绝：" + filePath + "；恢复动作：提供普通文件路径");
  } else if (stats.size === 0) {
    problems.push("空文件拒绝：" + filePath + "；恢复动作：先产生文件内容再做该检查");
  }
  return { ok: problems.length === 0, problems };
}

const FS_GUARD_CONTRACT = Object.freeze({ node: "N3", stage: 1, api: ["regularFileCheck"] });
