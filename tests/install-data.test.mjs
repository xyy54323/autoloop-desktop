import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import path from "node:path";
import os from "node:os";
import { DatabaseSync } from "node:sqlite";
import { dataMarker, prepareInstalledData } from "../backend/install-data.mjs";
import { createWorkflow, generateWorkflowCode, validateWorkflow, withApprovalComments } from "../shared/workflows.mjs";
import { initialInstalledPlatform, refreshInstalledBuiltIns } from "../backend/builtin-workflows.mjs";

const exec = promisify(execFile);
const python = process.env.AUTOLOOP_DESK_PYTHON || "F:/env/agent-autoloop/Scripts/python.exe";

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), "autoloop-install-data-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const install = path.join(root, "安装 目录");
  const legacy = path.join(root, "old");
  const profile = path.join(root, "profile");
  await Promise.all([
    mkdir(install), mkdir(path.join(legacy, "desk", "runs"), { recursive: true }),
    mkdir(path.join(profile, "Local Storage"), { recursive: true }),
  ]);
  const database = new DatabaseSync(path.join(legacy, "hub.db"));
  database.exec("CREATE TABLE facts (seq INTEGER); INSERT INTO facts VALUES (75); CREATE TABLE runs (state TEXT);");
  database.close();
  await writeFile(path.join(legacy, "master.key"), "x".repeat(43));
  await writeFile(path.join(legacy, "rules.json"), "{}");
  await writeFile(path.join(legacy, "desk", "runs", "checkpoint.json"), '{"waiting":true}');
  await writeFile(path.join(profile, "Local Storage", "draft"), "未保存的任务");
  return { install, legacy, profile };
}

test("copies legacy database, keys, checkpoints and drafts and leaves the source available", async t => {
  const { install, legacy, profile } = await fixture(t);
  const userWorkflows = JSON.stringify({ workflows: [{ name: "用户自定义论文流程" }] });
  await writeFile(path.join(legacy, "desk", "platform.json"), userWorkflows);
  const home = await prepareInstalledData(install, legacy, profile, async stage => {
    assert.deepEqual(await readdir(stage), [], "protection must happen before copying credentials");
  });
  assert.equal(home, path.join(await realpath(install), "Data"));
  const database = new DatabaseSync(path.join(home, "hub.db"));
  try { assert.equal(database.prepare("SELECT seq FROM facts").get().seq, 75); }
  finally { database.close(); }
  for (const file of ["master.key", "rules.json", "desk/runs/checkpoint.json"])
    assert.deepEqual(await readFile(path.join(home, file)), await readFile(path.join(legacy, file)));
  assert.equal(await readFile(path.join(home, "desktop-data", "Local Storage", "draft"), "utf8"), "未保存的任务");
  assert.equal(await readFile(path.join(home, "desk", "platform.json"), "utf8"), userWorkflows);
  assert.equal(JSON.parse(await readFile(path.join(home, dataMarker))).previousHome, legacy);
  await assert.doesNotReject(prepareInstalledData(install, "missing-old", "", async () => {}));
});

test("rejects an active scheduler, a failed copy and an unrelated target", async t => {
  const { install, legacy, profile } = await fixture(t);
  const protect = async () => {};
  await writeFile(path.join(legacy, "up.pid"), String(process.pid));
  await assert.rejects(prepareInstalledData(install, legacy, profile, protect), /旧调度器仍在运行/);
  await rm(path.join(legacy, "up.pid"));
  await writeFile(path.join(legacy, "rules.json"), "broken JSON");
  await assert.rejects(prepareInstalledData(install, legacy, profile, protect), SyntaxError);
  assert.deepEqual(await readdir(install), []);
  await mkdir(path.join(install, "Data"));
  await writeFile(path.join(install, "Data", "existing.txt"), "mine");
  await assert.rejects(prepareInstalledData(install, legacy, profile, protect), /目标已有数据/);
  assert.equal(await readFile(path.join(install, "Data", "existing.txt"), "utf8"), "mine");
});

test("a clean install seeds the development, weather and experiment execution workflows", async t => {
  const { install } = await fixture(t);
  const home = await prepareInstalledData(install, "", "", async () => {});
  assert.deepEqual((await readdir(home)).sort(), [dataMarker, "desk", "desktop-data"]);
  assert.equal(JSON.parse(await readFile(path.join(home, dataMarker))).previousHome, null);
  const platformFile = path.join(home, "desk", "platform.json");
  const initial = await readFile(platformFile, "utf8");
  const { workflows } = JSON.parse(initial);
  assert.deepEqual(workflows.map(entry => entry.draft.name), ["基础开发", "天气查询", "实验执行"]);
  const [development, weather, execution] = workflows;
  assert.equal(development.enabled, false);
  assert.equal(weather.enabled, true);
  assert.equal(development.draft.cwd, "");
  assert.equal(weather.published.cwd, "");
  assert.deepEqual(validateWorkflow(weather.published), []);
  assert.deepEqual(validateWorkflow(execution.published), []);
  assert.deepEqual(development.draft.nodes.map(node => node.name),
    ["Codex 处理", "审核判断", "批准执行方案", "人工审核", "审核分流", "完成"]);
  assert.deepEqual(development.draft.edges.filter(edge => edge.feedback).map(edge => [edge.source, edge.target]),
    [["approve_plan", "process"], ["review_dispatch", "process"]]);
  await prepareInstalledData(install, "", "", async () => {});
  assert.equal(await readFile(platformFile, "utf8"), initial);
});

function previousDevelopment(id) {
  const flow = createWorkflow("codex", "approval");
  const [plan, approval] = flow.nodes;
  return withApprovalComments({
    ...flow, id, name: "基础开发", description: "只读检查项目并拟定方案，经人工确认后实施和验证。",
    nodes: [
      { ...plan, name: "检查项目并给出方案", workspaceAccess: "read", tools: [],
        prompt: "只读检查当前工作区，给出可执行方案、会改的范围和验证方法。当前阶段只规划。\n任务：{{input}}" },
      { ...approval, name: "批准开发方案", question: "是否按此方案修改工作区？", options: ["批准实施", "取消"] },
      { ...plan, id: "execute", name: "实施并验证", workspaceAccess: "edit", tools: [], x: 820,
        inputFields: ["input", "output"],
        prompt: "在当前工作区实施用户已批准的方案。尽量只做相关改动，运行适用检查，汇报变更和验证结果。\n任务：{{input}}\n批准的方案：{{output}}" },
    ],
    edges: [
      flow.edges[0], flow.edges[1],
      { id: "approve-execute", source: "approve", target: "execute", condition: { field: "approved", op: "eq", value: true }, label: "批准实施" },
      { ...flow.edges[2], label: "取消" },
      { id: "execute-end", source: "execute", target: "__end__" },
    ],
  });
}

test("upgrades only the unedited 0.2.98 built-in template", async t => {
  const { install } = await fixture(t);
  const home = await prepareInstalledData(install, "", "", async () => {});
  const data = initialInstalledPlatform();
  const [entry] = data.workflows;
  const old = previousDevelopment(entry.id);
  const file = path.join(home, "desk", "platform.json");
  entry.draft = { ...old, cwd: "D:/customized" };
  const custom = JSON.stringify(data);
  await writeFile(file, custom);
  await refreshInstalledBuiltIns(home);
  assert.equal(await readFile(file, "utf8"), custom);

  entry.draft = old;
  await writeFile(file, JSON.stringify(data));
  await refreshInstalledBuiltIns(home);
  const updated = JSON.parse(await readFile(file, "utf8"));
  assert.equal(updated.workflows[0].draft.nodes.length, 6);
  assert.equal(updated.workflows[0].draft.createdAt, old.createdAt);
  assert.equal(updated.workflows[0].enabled, false);
  assert.deepEqual(updated.workflows[1], data.workflows[1]);
});

test("the built-in graph sends approvals and review feedback to the same Agent node", { skip: !existsSync(python) }, async t => {
  const { install } = await fixture(t);
  const workflow = initialInstalledPlatform().workflows[0].draft;
  const request = path.join(install, "graph.json");
  await writeFile(request, JSON.stringify({ workflow, source: generateWorkflowCode(workflow), approvalCommentsField: "approval_comments" }));
  await exec(python, ["-B", "-c", `
import json, sys
from pathlib import Path
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.types import Command
from workflow_runtime import WorkflowContext
request = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
calls = []
class Fixture(WorkflowContext):
    def agent(self, agent_id, prompt, field, state, inputs, **kwargs):
        access = self.nodes[self.current_node.get()]["workspaceAccess"]
        calls.append(access)
        if state["plan_decision"] == "同意":
            assert access == "edit"
            result = {"result": "已实施", "needs_review": True}
        elif state["review_decision"] == "要求修改":
            assert access == "edit" and state["approval_comments"]["review"] == "补验证"
            result = {"result": "已返修", "needs_review": True}
        else:
            assert access == "read"
            result = {"result": "拟实施", "needs_review": True, "continue_after_approval": True}
        return {field: json.dumps(result)}
scope = {}
exec(request["source"],scope)
graph = scope["build_graph"](Fixture(request), InMemorySaver())
config = {"configurable":{"thread_id":"approved"}}
initial = {field["name"]:field["default"] for field in request["workflow"]["fields"]}
value = graph.invoke(initial, config)
assert value["__interrupt__"][0].value["node"] == "approve_plan" and calls == ["read"]
value = graph.invoke(Command(resume={"chosen":"同意"}), config)
assert value["__interrupt__"][0].value["node"] == "review"
value = graph.invoke(Command(resume={"chosen":"要求修改","text":"补验证"}), config)
assert value["__interrupt__"][0].value["node"] == "review"
value = graph.invoke(Command(resume={"chosen":"通过"}), config)
assert "已返修" in value["output"] and calls == ["read","edit","edit"]
config = {"configurable":{"thread_id":"rejected"}}
graph.invoke(initial, config)
value = graph.invoke(Command(resume={"chosen":"拒绝"}), config)
assert "已拒绝" in value["output"] and calls == ["read","edit","edit","read"]
`, request], { env: { ...process.env, PYTHONPATH: path.resolve(import.meta.dirname, "../runtime"), PYTHONIOENCODING: "utf-8" },
    timeout: 20000 });
});
