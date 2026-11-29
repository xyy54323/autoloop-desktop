import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DeskService } from "../backend/service.mjs";
import { runVisuals } from "../shared/run-visuals.mjs";

test("the workflow graph reflects a timed-out scheduler retry without changing its checkpoint record", async t => {
  const home = await mkdtemp(path.join(tmpdir(), "autoloop-run-display-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const id = "paused-retry";
  const directory = path.join(home, "desk", "runs", id);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(home, "desk", "platform.json"), JSON.stringify({ version: 1, agents: [], workflows: [] }));
  const run = { id, autoloopRun: 185, status: "running", nodes: { prepare: { status: "completed" } } };
  const file = path.join(directory, "run.json");
  await writeFile(file, JSON.stringify(run));
  await writeFile(path.join(directory, "events.jsonl"), JSON.stringify({ type: "node_start", node: "extract/analyze" }));

  const retry = { id: 185, state: "queued", rule: "migration", error: "执行超时" };
  const line = { name: retry.rule, paused: { reason: "暂停" } };
  const state = { runs: [retry], lines: [line] };
  const desk = new DeskService({ home });
  desk.request = async route => {
    assert.equal(route, "/v1/state");
    return state;
  };

  async function verify(display, nodeStatus) {
    const detail = await desk.workflowRun({ id });
    const { runs: [summary] } = await desk.platform.snapshot({ state });
    assert.deepEqual(detail.display, display);
    assert.deepEqual(summary.display, display);
    assert.equal(summary.state, "running");
    assert.equal(runVisuals(detail).nodes.get("extract/analyze").status, nodeStatus);
    assert.equal(runVisuals(detail).nodes.get("prepare").status, "completed");
  }

  await verify({ status: "paused", error: retry.error }, "paused");
  retry.state = "claimed";
  await verify({ status: "running", schedulePaused: true }, "running");
  line.paused = null;
  retry.state = "queued";
  await verify({ status: "queued", error: retry.error }, "stopped");
  retry.state = "claimed";
  await verify(undefined, "running");
  retry.state = "failed";
  await verify({ status: "failed", error: retry.error }, "failed");
  assert.equal(await readFile(file, "utf8"), JSON.stringify(run));
});
