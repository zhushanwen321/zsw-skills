// 骨架期专用：未实现函数的统一报错出口。
// 为什么单独一个文件：阶段 0 的每个导出函数都抛它，消息格式统一（cli/trellis.mjs 按前缀识别
// 并映射退出码 2），实现完成后逐个删掉调用点；阶段收口时本文件随之删除。

/**
 * @param {string} where 模块名.函数名（带阶段号，如 "records.appendRecord（阶段 1）"）
 * @returns {never}
 */
export function notImplemented(where) {
  throw new Error("notImplemented: " + where);
}
