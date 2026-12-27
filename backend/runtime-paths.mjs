import { existsSync } from "node:fs";
import path from "node:path";

// Use the drive containing the application, never the cwd supplied by a task.
const root = path.parse(import.meta.dirname).root;
export function projectTool(relative, fallback = "") {
  if (process.platform !== "win32" || !/^[a-z]:\\$/i.test(root)) return fallback;
  const candidate = path.join(root, relative);
  return existsSync(candidate) ? candidate : fallback;
}

export function deskPython(bundled) {
  return process.env.AUTOLOOP_DESK_PYTHON || bundled ||
    projectTool("env/agent-autoloop/Scripts/python.exe", "python");
}

export function paperPython() {
  return process.env.AUTOLOOP_PAPER_PYTHON || projectTool("env/python/python.exe");
}
