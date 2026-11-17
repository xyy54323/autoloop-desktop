import test from "node:test";
import assert from "node:assert/strict";
import { runVisuals } from "../shared/run-visuals.mjs";

test("execution visuals preserve parallel nodes, actual branches, waiting, and loop re-entry", () => {
  const run = { status: "running", events: [
    { type: "node_start", node: "a", input: { value: 1 } },
    { type: "node_start", node: "b" },
    { type: "node_end", node: "a", update: { value: 2 } },
    { type: "edge_taken", source: "a", target: "c" },
    { type: "node_start", node: "c" },
    { type: "node_waiting", node: "c" },
    { type: "node_start", node: "a", input: { value: 2 } },
  ] };
  const result = runVisuals(run);
  assert.equal(result.nodes.get("a").status, "running");
  assert.equal(result.nodes.get("b").status, "running");
  assert.equal(result.nodes.get("c").status, "waiting");
  assert.equal(result.nodes.get("a").output, undefined);
  assert.deepEqual([...result.edges], ["a:c"]);
  assert.equal(runVisuals({ ...run, status: "cancelled" }).nodes.get("b").status, "stopped");
  assert.equal(runVisuals({ ...run, status: "failed", error: "failed" }).nodes.get("a").error, "failed");
});
