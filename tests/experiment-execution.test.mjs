import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import { experimentExecutionWorkflow } from "../backend/experiment-execution.mjs";
import { Platform } from "../backend/platform.mjs";
import { experimentExecutionFiles, experimentExecutionFolder, experimentExecutionId } from "../shared/experiment-execution.mjs";
import { isDispatchableWorkflow } from "../shared/workflow-status.mjs";
import { generateWorkflowCode, validateWorkflow } from "../shared/workflows.mjs";

const python = process.env.AUTOLOOP_DESK_PYTHON || "F:/env/agent-autoloop/Scripts/python.exe";
const exec = promisify(execFile);

async function workspace(t) {
  const folder = await mkdtemp(path.join(tmpdir(), "autoloop-execution-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  return folder;
}

test("experiment execution receives the explicitly selected workspace and Markdown file through the normal workflow entry point", async t => {
  const folder = await workspace(t);
  const plan = path.join(folder, "实验方案.md");
  await writeFile(plan, "# 实验方案");
  const workflow = { ...experimentExecutionWorkflow(), cwd: folder };
  const entry = { id: workflow.id, draft: workflow, published: workflow, enabled: true };
  assert.deepEqual(validateWorkflow(workflow, []), []);
  assert.equal(isDispatchableWorkflow(entry), false);
  let task;
  const platform = new Platform({
    home: folder,
    configuration: async () => ({ rules: { agents: {}, rules: [] } }),
    saveTask: async input => { task = input; },
    taskAction: async () => ({ run: 9 }),
  });
  platform.read = async () => ({ workflows: [entry] });
  const request = { id: experimentExecutionId, cwd: folder, initialState: { plan_file: plan } };
  await assert.rejects(platform.runWorkflow({ ...request, cwd: "" }), /工作目录/);
  await assert.rejects(platform.runWorkflow({ ...request, initialState: {} }), /实验方案文件/);
  assert.equal((await platform.runWorkflow(request)).run, 9);
  assert.equal(task.cwd, folder);
  assert.equal(task.initialState.plan_file, plan);
  assert.match(task.initialState.plan_sha256, /^[a-f0-9]{64}$/u);
});

test("the executable graph runs pilot before formal, reviews anomalies only, and retains measured results", { skip: !existsSync(python) }, async t => {
  const folder = await workspace(t);
  const workflow = experimentExecutionWorkflow();
  const source = path.join(folder, "graph.py");
  await writeFile(source, generateWorkflowCode(workflow));
  await writeFile(path.join(folder, "run.py"), [
    "import json, os, sys",
    "from pathlib import Path",
    "kind = sys.argv[1]",
    "with (Path(os.environ['AUTOLOOP_EXPERIMENT_WORKSPACE']) / 'runner.log').open('a') as log:",
    "    log.write(kind + '\\n')",
    "reference = [{'sample': '1', 'group': group, 'metrics': {'seconds': value}} for group, value in [('A', 10), ('B', 8)]]",
    "Path(os.environ['AUTOLOOP_EXPERIMENT_RECEIPT']).write_text(json.dumps({'records': reference, 'checks': {'timing': kind != 'pilot-fail'}}), encoding='utf-8')",
  ].join("\n"));
  const runner = (id, phase, arg, limit = 0) => ({
    id, phase, mode: "offline", experiment: "restore", script: "run.py", args: [arg],
    groups: { A: 1, B: 1 }, paired: true, checks: ["timing"],
    comparisons: [{ metric: "seconds", unit: "s", aggregate: "mean", baseline: "A", candidate: "B",
      rule: { on: "difference", op: "atMost", value: limit } }],
  });
  const planFor = async (name, manifest) => {
    const file = path.join(folder, name + ".md");
    await writeFile(file, "# 实验方案\n" + (manifest ? "\n" + [
      "\x60\x60\x60experiment-execution", JSON.stringify(manifest), "\x60\x60\x60",
    ].join("\n") + "\n" : ""));
    return file;
  };
  await planFor("normal", { version: 1, batches: [
    runner("formal", "formal", "formal-negative", -4), runner("pilot", "pilot", "pilot"), // file order is immaterial
  ] });
  await planFor("abnormal", { version: 1, batches: [
    runner("pilot", "pilot", "pilot-fail"), runner("formal", "formal", "should-not-run"),
  ] });
  await planFor("malformed", { version: 1, batches: [{ ...runner("pilot", "pilot", "should-not-run"), script: "../outside.py" }] });
  await planFor("no-binding");
  const fixture = path.join(folder, "workflow.json");
  await writeFile(fixture, JSON.stringify(workflow));
  const script = [
    "import json, sys",
    "sys.path.insert(0, sys.argv[2])",
    "from pathlib import Path",
    "from workflow_runtime import WorkflowContext",
    "from experiment_execution import pilot",
    "from langgraph.checkpoint.memory import InMemorySaver",
    "root = Path(sys.argv[1])",
    "workflow = json.loads((root / 'workflow.json').read_text(encoding='utf-8'))",
    "scope = {}",
    "exec((root / 'graph.py').read_text(encoding='utf-8'), scope)",
    "reviews = []",
    "class OfflineContext(WorkflowContext):",
    "    def agent(self, agent_id, prompt, field, state, inputs):",
    "        assert self.current_node.get() == 'review' and state['anomalies']",
    "        reviews.append(self.request['session'])",
    "        return {field: '检查批次日志'}",
    "states = {}",
    "for scenario in ('normal', 'abnormal', 'malformed', 'no-binding'):",
    "    request = {'workflow': workflow, 'session': scenario, 'cwd': str(root),",
    "               'agents': [{'id': 'codex', 'enabled': True, 'callable': True}]}",
    "    initial = {field['name']: field['default'] for field in workflow['fields']}",
    "    initial['plan_file'] = str(root / (scenario + '.md'))",
    "    graph = scope['build_graph'](OfflineContext(request), InMemorySaver())",
    "    states[scenario] = graph.invoke(initial, {'configurable': {'thread_id': scenario}})",
    "    assert states[scenario]['report_files']",
    "    if scenario == 'normal':",
    "        assert pilot(request, states[scenario])['pilot_results'][0]['status'] == 'passed'",
    "assert states['normal']['formal_results'][0]['status'] == 'criterion_not_met'",
    "assert states['abnormal']['formal_results'][0]['status'] == 'deferred'",
    "assert reviews == ['abnormal', 'malformed', 'no-binding']",
  ].join("\n");
  await exec(python, ["-X", "utf8", "-B", "-c", script, folder, path.resolve(import.meta.dirname, "../runtime")], { timeout: 30000 });
  assert.equal((await readFile(path.join(folder, "runner.log"), "utf8")).replace(/\r\n/g, "\n"), "pilot\nformal-negative\npilot-fail\n");
  for (const file of experimentExecutionFiles)
    assert((await readFile(path.join(folder, experimentExecutionFolder, "normal", file), "utf8")).length > 0);
  assert.match(await readFile(path.join(folder, experimentExecutionFolder, "normal", "对照结果.csv"), "utf8"), /mean,A,10\.0,B,8\.0,-2\.0/u);
});
