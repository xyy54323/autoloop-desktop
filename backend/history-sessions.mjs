import { lstat, readdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { codexServer, isAutoloopCodexRun } from "../runtime/reference-conversations.mjs";

const logicalPath = value => process.platform === "win32"
  ? value.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\(?=[a-z]:\\)/i, "") : value;

function inside(parent, child) {
  const relative = path.relative(parent, child);
  return Boolean(relative) && relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative);
}

async function rolloutBytes(file, home) {
  if (typeof file !== "string" || !path.isAbsolute(file)) return null;
  const actual = await realpath(file).catch(() => "");
  if (!actual || !["sessions", "archived_sessions"].some(name => inside(path.join(home, name), logicalPath(actual))))
    return null;
  const info = await lstat(file).catch(() => null);
  return info?.isFile() ? info.size : null;
}

export async function planCodexHistory(agents, candidates) {
  const launch = agents.find(agent => agent.id === "codex" && agent.launch)?.launch;
  if (!launch || !candidates.size) return { sessions: [], launch };
  const env = { ...process.env, ...launch.env };
  const home = logicalPath(await realpath(path.isAbsolute(env.CODEX_HOME || "") ? env.CODEX_HOME : path.join(homedir(), ".codex")).catch(() => ""));
  if (!home) return { sessions: [], launch };
  const entries = await readdir(home, { withFileTypes: true });
  const index = entries.filter(entry => entry.isFile() && /^state_\d+\.sqlite$/.test(entry.name))
    .sort((a, b) => Number(b.name.match(/\d+/)[0]) - Number(a.name.match(/\d+/)[0]))[0];
  if (!index) return { sessions: [], launch };
  const sessions = [];
  let database;
  try {
    database = new DatabaseSync(path.join(home, index.name), { readOnly: true, timeout: 1500 });
    const find = database.prepare(`SELECT id, rollout_path, name, source, preview, first_user_message AS title
      FROM threads WHERE id = ? AND attached_thread_parent_id IS NULL
      AND NOT EXISTS (SELECT 1 FROM threads AS side WHERE side.attached_thread_parent_id = threads.id)
      AND NOT EXISTS (SELECT 1 FROM thread_spawn_edges WHERE parent_thread_id = threads.id)`);
    for (const id of candidates) {
      const row = find.get(id);
      if (row?.source !== "exec" || row.name || !isAutoloopCodexRun(row)) continue;
      const bytes = await rolloutBytes(row.rollout_path, home);
      if (bytes !== null) sessions.push({ id, bytes });
    }
  } catch {
    // Older or unreadable databases cannot establish that the thread is isolated.
    return { sessions: [], launch };
  } finally { database?.close(); }
  return { sessions, launch, env };
}

export async function purgeCodexHistory({ sessions, launch, env }) {
  const failed = new Set(sessions.map(item => item.id));
  let bytes = 0;
  if (!sessions.length) return { failed, deleted: 0, bytes };
  try {
    await codexServer(launch, homedir(), env, async call => {
      for (const item of sessions) {
        try {
          const { thread } = await call("thread/read", { threadId: item.id, includeTurns: false });
          if (thread?.id !== item.id || thread.source !== "exec" || thread.name ||
              thread.status?.type === "active" || thread.attachedToThreadId || !isAutoloopCodexRun(thread)) continue;
          await call("thread/delete", { threadId: item.id });
          failed.delete(item.id);
          bytes += item.bytes;
        } catch { /* Keep the Autoloop evidence available for the next attempt. */ }
      }
    }, 60000);
  } catch { /* Report the remaining sessions through the cleanup result. */ }
  return { failed, deleted: sessions.length - failed.size, bytes };
}
