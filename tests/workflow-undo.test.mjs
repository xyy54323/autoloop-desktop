import test from "node:test";
import assert from "node:assert/strict";
import { WorkflowUndo } from "../shared/workflow-undo.mjs";

test("workflow undo restores independent operations, coalesces typing, and skips inverse text edits", () => {
  const history = new WorkflowUndo();
  const start = { id: "a", name: "流程", nodes: [] };
  history.bind(start);
  const added = { ...start, nodes: [{ id: "node", x: 100, y: 100 }] };
  history.record(added);
  const moved = structuredClone(added); moved.nodes[0].x = 200;
  history.record(moved);
  history.bind(moved);
  assert.deepEqual(history.undo("a"), added, "saving and returning to the same draft must retain undo");
  assert.deepEqual(history.undo("a"), start);
  assert.equal(history.undo("a"), null);
  history.record({ ...start, name: "新" }, { group: "name", at: 100 });
  history.record({ ...start, name: "新名字" }, { group: "name", at: 200 });
  assert.deepEqual(history.undo("a"), start);
  history.record({ ...start, name: "文字" }, { group: "name", at: 300 });
  history.record(start, { group: "name", at: 400 });
  assert.equal(history.undo("a"), null, "native text undo must not leave an inverse graph operation");
});

test("undo histories stay separate, discard stale external edits, and preserve explicit catalog renames", () => {
  const history = new WorkflowUndo(2), a = { id: "a", name: "A", value: 0 }, b = { id: "b", name: "B", value: 0 };
  history.bind(a); history.record({ ...a, value: 1 });
  history.bind(b); history.record({ ...b, value: 2 });
  history.rename("a", "更名 A");
  assert.deepEqual(history.undo("a"), { ...a, name: "更名 A" });
  assert.deepEqual(history.undo("b"), b);
  history.record({ ...b, value: 1 });
  history.bind({ ...b, value: 99 });
  assert.equal(history.undo("b"), null);
  history.record({ ...b, value: 100 }); history.record({ ...b, value: 101 }); history.record({ ...b, value: 102 });
  assert.equal(history.undo("b").value, 101);
  assert.equal(history.undo("b").value, 100);
  assert.equal(history.undo("b"), null);
  history.remove("a"); assert.equal(history.undo("a"), null);
});
