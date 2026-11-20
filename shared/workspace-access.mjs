export const workspaceAccessLabels = Object.freeze({ edit: "工作区可写", full: "完全权限" });
export const workspaceAccess = value =>
  typeof value === "string" && Object.hasOwn(workspaceAccessLabels, value) ? value : undefined;

export function feishuWorkspaceAccess(text) {
  const match = /^\s*(?:工作区权限|权限)[ \t]*[:：][ \t]*(工作区可写|完全权限)[ \t]*(?:\r?\n|$)/u.exec(text);
  if (!match) return { instructions: text };
  return { access: match[1] === workspaceAccessLabels.full ? "full" : "edit", instructions: text.slice(match[0].length) };
}
