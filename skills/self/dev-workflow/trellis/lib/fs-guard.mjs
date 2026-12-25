// fs-guard 骨架（阶段 0）：签名与 docs/3 一致，实现待后续阶段；函数体统一抛 notImplemented。
import { notImplemented } from "./not-implemented.mjs";


/**
 * 常规文件检查（符号链接 / 越界路径一律拒）。
 * @param {string} filePath
 * @returns {{ ok: boolean; problems: string[] }}
 */
export function regularFileCheck(filePath) {
  throw notImplemented("fs-guard.regularFileCheck（阶段 1）：" + filePath);
}

/** @candidate trellis:A */
const FS_GUARD_CONTRACT_D_A = Object.freeze({ node: "N3", stage: 1, api: ["regularFileCheck"] });
