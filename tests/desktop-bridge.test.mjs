// A working main-process handler can still be unreachable from a sandboxed window.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";

test("continuing a task and opening a result reach the desktop bridge, unknown calls stay blocked", async () => {
  let desk;
  const calls = [];
  const electron = {
    contextBridge: { exposeInMainWorld(key, api) { if (key === "desk") desk = api; } },
    ipcRenderer: { async invoke(...args) { calls.push(args); return { ok: true, data: "sent" }; } },
  };
  runInNewContext(await readFile(new URL("../electron/preload.cjs", import.meta.url), "utf8"), {
    require: name => { assert.equal(name, "electron"); return electron; },
  });
  const task = { taskId: 3, text: "继续", requestId: "request" };
  const result = { id: "run", name: "实验报告.md" };
  assert.equal(await desk.call("continueTask", task), "sent");
  assert.equal(await desk.call("openWorkflowResult", result), "sent");
  await assert.rejects(desk.call("configuration"), /未知操作/);
  assert.deepEqual(calls, [["desk", "continueTask", task], ["desk", "openWorkflowResult", result]]);
});
