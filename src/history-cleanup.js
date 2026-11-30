import { confirmAction } from "./dialog.js";
import { formatBytes } from "./storage-ui.js";

let pendingCleanup = false;
export async function confirmHistoryCleanup(call, input, title, confirmLabel, button) {
  if (pendingCleanup) return null;
  pendingCleanup = true;
  const original = button.innerHTML;
  try {
    button.disabled = true;
    button.textContent = "正在统计…";
    const preview = await call("historyCleanupPreview", input);
    button.disabled = false;
    button.innerHTML = original;
    if (!preview.count) return { empty: true };
    const { folders, sessions, bytes, token } = preview;
    const message = `将删除 ${folders} 个运行目录和 ${sessions} 条专用 Codex 后台会话，预计释放 ${formatBytes(bytes)}。删除后无法从这些运行的检查点继续。`;
    if (!await confirmAction({ title, message, confirmLabel, danger: true })) return null;
    button.disabled = true;
    button.textContent = "正在清理…";
    return await call(input.clear ? "clearHistory" : "deleteHistory", { ...input, token });
  } finally {
    pendingCleanup = false;
    button.disabled = false;
    button.innerHTML = original;
  }
}

export function historyCleanupMessage(result) {
  const { removed, cleanup } = result;
  if (cleanup.failed) return `已释放 ${formatBytes(cleanup.bytes)}，${cleanup.failed} 项未能清理`;
  if (removed.native.length || removed.workflow.length || cleanup.removedFolders || cleanup.removedSessions)
    return `已清理运行记录，释放 ${formatBytes(cleanup.bytes)}`;
  return "没有可清理的记录";
}
