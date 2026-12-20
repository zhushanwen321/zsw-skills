// 常规文件读/写护栏（G3-01）：门禁的读路径来自 git ls-files 枚举清单，symlink 无论指向什么都入清单——
// 不检查直接 open，symlink→FIFO 会让 readFileSync 永久阻塞（无超时无恢复指引）。打开前先 stat
// （跟随链接）判常规文件；写侧同理——writeFileSync 打开 FIFO 同样阻塞。
// TOCTOU（检查与打开之间被替换）不在此防线内：能改任务仓文件的一方本来就能改出任意内容，
// 本护栏堵的是「意外/构造的非常规文件让门禁挂死」这一类。
import { statSync } from "node:fs";

/** absPath 打开前检查：须指向常规文件（symlink 跟随到常规文件放行）。ENOENT 照透给调用方
 *  （缺失语义各调用点不同：有出声、有按空处理）；其余非常规形态拒绝并带原因。 */
export function regularFileCheck(absPath) {
  let st;
  try {
    st = statSync(absPath);
  } catch (err) {
    return { ok: false, code: err?.code ?? "EUNKNOWN", message: err?.message ?? String(err) };
  }
  if (st.isFile()) return { ok: true };
  return {
    ok: false,
    code: "EFTYPE",
    message: `不是常规文件（${st.isFIFO() ? "FIFO" : st.isDirectory() ? "目录" : st.isSymbolicLink() ? "悬空或特殊链接" : "设备/socket 等特殊文件"}）——拒绝打开（打开非常规文件可能永久阻塞）`,
  };
}
