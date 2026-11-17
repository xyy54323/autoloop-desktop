import test from "node:test";
import assert from "node:assert/strict";
import { checkpointTitle, checkpointNext } from "../shared/checkpoints.mjs";

test("checkpoint names use the executed nodes, including parallel branches and repeated loop steps", () => {
  const workflow = { nodes: [{ id: "a", name: "搜索资料" }, { id: "b", name: "整理结果" }] };
  assert.equal(checkpointTitle({ step: -1 }, workflow), "输入准备");
  assert.equal(checkpointTitle({ step: 0 }, workflow), "开始");
  assert.equal(checkpointTitle({ step: 1, nodes: ["a", "b"] }, workflow), "搜索资料、整理结果 · 完成");
  assert.equal(checkpointTitle({ step: 9, nodes: ["a"] }, workflow), "搜索资料 · 完成");
  assert.equal(checkpointNext({ next: ["b"] }, workflow), "整理结果");
  assert.equal(checkpointTitle({ step: 5, nodes: [] }, workflow), "保存进度");
});
