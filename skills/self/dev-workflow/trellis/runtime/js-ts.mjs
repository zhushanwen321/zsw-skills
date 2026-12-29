// trellis:runtime
// 未实现标记助手：随 trellis 技能包注入任务仓（任务仓不自备同名文件，防止实现漂移）。
// 任务仓源码统一写 `throw notImplemented("<节点 id>")`；runner 判定读错误对象属性
// （code / name / nodeId），不解析文案；message 固定前缀仅供 TAP 文本通道恢复 nodeId。

const MARKER_CODE = "TRELLIS_NOT_IMPLEMENTED";
const MESSAGE_PREFIX = "not implemented: ";

export const NOT_IMPLEMENTED_CODE = MARKER_CODE;
export const NOT_IMPLEMENTED_MESSAGE_PREFIX = MESSAGE_PREFIX;

export class NotImplementedError extends Error {
  /**
   * @param {string} nodeId 预声明节点 id（宿主分配，永不改值）
   */
  constructor(nodeId) {
    super(MESSAGE_PREFIX + nodeId);
    this.name = MARKER_CODE;
    this.code = MARKER_CODE;
    this.nodeId = nodeId;
  }
}

/**
 * 构造未实现标记错误实例（由调用处 throw，本函数自身不抛出）。
 * @param {string} nodeId 预声明节点 id
 * @returns {NotImplementedError}
 */
export function notImplemented(nodeId) {
  if (typeof nodeId !== "string" || nodeId.length === 0) {
    throw new Error("参数错误：notImplemented 的 nodeId 必须是非空字符串（标记按 nodeId 关联骨架节点），收到 " + JSON.stringify(nodeId) + "；恢复动作：写成 throw notImplemented(\"<节点 id>\")，节点 id 从预声明节点集取");
  }
  return new NotImplementedError(nodeId);
}

/**
 * 判定错误是否为未实现标记错误（读 code 属性，不解析文案）。
 * @param {unknown} err
 * @returns {boolean}
 */
export function isNotImplementedError(err) {
  return typeof err === "object" && err !== null && /** @type {{ code?: unknown }} */ (err).code === MARKER_CODE;
}
