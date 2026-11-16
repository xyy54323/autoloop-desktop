const key = ["autoloop", "preferences", "v1"].join(".");
let preferences;
try { preferences = JSON.parse(localStorage.getItem(key) || "{}"); } catch { preferences = {}; }
export const autoSaveEnabled = () => preferences?.autoSave !== false;
export function setAutoSave(enabled) {
  const next = { autoSave: Boolean(enabled) };
  localStorage.setItem(key, JSON.stringify(next));
  preferences = next;
}
