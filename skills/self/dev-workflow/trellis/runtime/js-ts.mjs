// trellis:runtime

const MARKER_CODE = "TRELLIS_NOT_IMPLEMENTED";
const MESSAGE_PREFIX = "not implemented: ";

export const NOT_IMPLEMENTED_CODE = MARKER_CODE;
export const NOT_IMPLEMENTED_MESSAGE_PREFIX = MESSAGE_PREFIX;

export class NotImplementedError extends Error {
  /** @param {string} nodeId */
  constructor(nodeId) {
    super(MESSAGE_PREFIX + nodeId);
    this.name = MARKER_CODE;
    this.code = MARKER_CODE;
    this.nodeId = nodeId;
  }
}

/**
 * @param {string} nodeId
 * @returns {NotImplementedError}
 */
export function notImplemented(nodeId) {
  if (typeof nodeId !== "string" || nodeId.length === 0) {
    throw new Error("参数错误：notImplemented 的 nodeId 必须是非空字符串（标记按 nodeId 关联骨架节点），收到 " + JSON.stringify(nodeId) + "；恢复动作：写成 throw notImplemented(\"<节点 id>\")，节点 id 从预声明节点集取");
  }
  return new NotImplementedError(nodeId);
}

/**
 * @param {unknown} err
 * @returns {boolean}
 */
export function isNotImplementedError(err) {
  return typeof err === "object" && err !== null && /** @type {{ code?: unknown }} */ (err).code === MARKER_CODE;
}
