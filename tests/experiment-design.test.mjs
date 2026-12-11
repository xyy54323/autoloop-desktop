import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { experimentDesignWorkflow, prepareExperimentInputs, researchDesignInputs } from "../backend/experiment-design.mjs";
import { experimentDesignId, experimentPlanFile } from "../shared/experiment-design.mjs";
import { generateWorkflowCode, validateWorkflow } from "../shared/workflows.mjs";
import { isDispatchableWorkflow } from "../shared/workflow-status.mjs";
import { workflowResultFiles } from "../src/workflow-results.js";

const python = process.env.AUTOLOOP_DESK_PYTHON || "F:/env/agent-autoloop/Scripts/python.exe";
const exec = promisify(execFile);
const run = {
  id: "study-1", status: "done", state: {
    report_files: ["研究结论.md"],
    innovations: [{ title: "并行归档", experiment: "比较归档耗时" }],
    existing_contributions: { items: [{ title: "并行归档", closest: { title: "对照论文", page: 3, link: "论文/1/原文.pdf" } }] },
  },
};

test("experiment design carries selected ideas and their original references from the completed research run", async () => {
  const [idea] = researchDesignInputs(run);
  assert.deepEqual(idea.reference, { title: "对照论文", page: 3, link: "论文/1/原文.pdf" });
  const options = { selected: [0], mode: "manual", conditions: { run: "运行测试入口" } };
  const state = await prepareExperimentInputs(run, "研究结论.md", options);
  assert.deepEqual(state.research, { id: run.id, report: "研究结论.md", ideas: [idea] });
  assert.equal(state.experiment_conditions["项目怎么运行"], "运行测试入口");
  await assert.rejects(prepareExperimentInputs(run, "", { ...options, selected: [1] }), /重新选择/);
  await assert.rejects(prepareExperimentInputs(run, "", { ...options, conditions: {} }), /填写已知/);
  const own = await prepareExperimentInputs(run, "", { selected: [], own: "手动验证", mode: "inventory" });
  assert.equal(own.own_ideas, "手动验证");
  assert.equal(own.inventory_requested, true);
  assert.match(workflowResultFiles(run, String), /data-experiment-design/);
  assert.doesNotMatch(workflowResultFiles({ status: "done", state: { report_files: [experimentPlanFile] } }, String), /data-experiment-design/);
});

test("both condition paths support plan revision and only an approved plan is written", { skip: !existsSync(python) }, async t => {
  const folder = await mkdtemp(path.join(tmpdir(), "experiment-design-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const workflow = experimentDesignWorkflow("codex");
  assert.deepEqual(validateWorkflow(workflow, [{ id: "codex", enabled: true, callable: true }]), []);
  assert.equal(isDispatchableWorkflow({ id: experimentDesignId, published: workflow, enabled: true }), false);
  const fixture = path.join(folder, "request.json");
  await writeFile(fixture, JSON.stringify({ workflow, source: generateWorkflowCode(workflow), cwd: folder,
    runDirectory: folder, approvalCommentsField: "approval_comments" }));
  const script = [
    "import json, sys",
    "from pathlib import Path",
    "from langgraph.checkpoint.memory import InMemorySaver",
    "from langgraph.types import Command",
    "from workflow_runtime import WorkflowContext",
    "request = json.loads(Path(sys.argv[1]).read_text(encoding='utf8'))",
    "namespace = {}",
    'exec(request["source"], namespace)',
    "calls = []",
    "class OfflineContext(WorkflowContext):",
    "    def agent(self, agent_id, prompt, field, state, inputs, **kwargs):",
    "        step = self.current_node.get()",
    "        calls.append(step)",
    '        assert self.nodes[step]["workspaceAccess"] == "read"',
    '        if step == "inventory":',
    '            return {field: "## 资源盘点\\n待确认测试机"}',
    '        assert step == "draft"',
    '        if state["inventory_requested"]:',
    '            assert "使用测试机" in state["confirmed_conditions"]',
    '        revision = state.get("approval_comments", {}).get("plan_review", "")',
    '        return {field: "# 对照实验\\n" + (revision or "草稿")}',
    "for scenario in ('manual', 'inventory', 'cancel'):",
    '    request["session"] = scenario',
    "    calls.clear()",
    '    initial = {field["name"]:field["default"] for field in request["workflow"]["fields"]}',
    '    initial.update(research={"id":"original-study","ideas":["并行归档"]}, experiment_conditions={"项目怎么运行":"运行脚本"}, inventory_requested=scenario=="inventory")',
    '    graph = namespace["build_graph"](OfflineContext(request), InMemorySaver())',
    '    config = {"configurable": {"thread_id": scenario}, "recursion_limit": 50}',
    "    state = graph.invoke(initial, config)",
    '    target = Path(request["cwd"]) / "实验设计" / scenario / "实验方案.md"',
    '    if scenario == "inventory":',
    '        assert state["__interrupt__"][0].value["node"] == "resource_review"',
    '        state = graph.invoke(Command(resume={"chosen":"确认条件","text":"使用测试机"}), config)',
    '    assert state["__interrupt__"][0].value["node"] == "plan_review"',
    "    assert not target.exists()",
    '    if scenario == "cancel":',
    '        graph.invoke(Command(resume={"chosen":"取消"}), config)',
    "        assert not target.exists()",
    "        continue",
    '    state = graph.invoke(Command(resume={"chosen":"退回修改","text":"加入基准组"}), config)',
    '    assert state["__interrupt__"][0].value["node"] == "plan_review"',
    "    assert not target.exists()",
    '    state = graph.invoke(Command(resume={"chosen":"通过"}), config)',
    '    assert "加入基准组" in target.read_text(encoding="utf8")',
    '    assert state["report_files"] == ["实验方案.md"]',
    '    assert calls == (["inventory", "draft", "draft"] if scenario == "inventory" else ["draft", "draft"])',
  ].join("\n");
  await exec(python, ["-X", "utf8", "-B", "-c", script, fixture], {
    env: { ...process.env, PYTHONPATH: path.resolve(import.meta.dirname, "../runtime") }, timeout: 30000,
  });
});
