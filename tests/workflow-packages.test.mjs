import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DeskService } from "../backend/service.mjs";
import { exportWorkflowPackage, WorkflowPackages } from "../backend/workflow-packages.mjs";
import { packageHash } from "../backend/workflow-package-assets.mjs";
import { createWorkflow } from "../shared/workflows.mjs";
import { resolveWorkflowModules } from "../shared/workflow-modules.mjs";

async function fixture(t) {
  const home = await mkdtemp(path.join(tmpdir(), "autoloop-workflow-package-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  await writeFile(path.join(home, "rules.json"), JSON.stringify({ rules: [], agents: {} }));
  return new DeskService({ home, python: "python" });
}

test("workflow packages import modules and scripts as disabled drafts, bind dependencies and deduplicate", async t => {
  const source = await fixture(t), destination = await fixture(t);
  const tools = path.join(source.platform.directory, "workflow-tools");
  await mkdir(tools, { recursive: true });
  const script = "raise RuntimeError('execution must require a run')\n";
  const scriptPath = path.join(tools, `example_${packageHash(script).slice(0, 16)}.py`);
  await writeFile(scriptPath, script);
  const externalPath = path.join(source.home, "local-tool.exe");
  const step = { ...createWorkflow("", "code"), name: "论文子流程", modulePorts: { inputs: ["input"], outputs: ["output"] } };
  step.nodes[0].code = `from runpy import run_path\nrecipe = run_path(${JSON.stringify(scriptPath)})\nreturn {"output": ${JSON.stringify(externalPath)}}`;
  const root = { ...createWorkflow("", "code"), name: "论文研究", cwd: source.home };
  root.nodes[0] = { ...root.nodes[0], type: "module", moduleId: step.id, inputs: { input: "input" }, outputs: { output: "output" } };
  await source.platform.update(null, data => {
    data.workflows.push(
      { id: step.id, draft: step, published: { ...step, publishedAt: "2026-11-29T00:00:00.000Z" } },
      { id: root.id, draft: root, published: null },
    );
  });
  const exported = await exportWorkflowPackage(source.platform, root.id);
  const envelope = JSON.parse(exported.source);
  assert.equal(envelope.assets.length, 1);
  assert.equal(envelope.workflows.length, 2);
  assert(!exported.source.includes(JSON.stringify(source.home).slice(1, -1)));
  const importer = new WorkflowPackages(destination.platform);
  await importer.directory(importer.inbox);
  await writeFile(path.join(importer.inbox, exported.filename), exported.source);
  let result = (await importer.scan()).packages[0];
  assert.equal(result.status, "imported", result.error);
  assert.deepEqual(result.dependencies.map(item => item.name), ["local-tool.exe"]);
  let data = await destination.platform.read();
  const parent = data.workflows.find(item => item.id === result.id);
  assert.equal(parent.published, null);
  assert.equal(parent.draft.cwd, "");
  assert.equal(parent.enabled, false);
  assert.notEqual(parent.draft.nodes[0].moduleId, step.id);
  assert.match(parent.errors.join("\n"), /未配置的本机依赖/);
  const importedScript = path.join(destination.platform.directory, "workflow-tools", `bundle_${packageHash(script)}.py`);
  assert.equal(await readFile(importedScript, "utf8"), script);
  const replacement = path.join(destination.home, "replacement.exe");
  await writeFile(replacement, "");
  result = (await importer.bind({ filename: result.filename, digest: result.digest,
    paths: { [result.dependencies[0].id]: replacement } })).packages[0];
  assert.deepEqual(result.dependencies, []);
  data = await destination.platform.read();
  const resolved = resolveWorkflowModules(data.workflows.find(item => item.id === result.id).draft, data.workflows);
  assert(resolved.modules.process.nodes[0].code.includes(JSON.stringify(replacement)));
  assert(resolved.modules.process.nodes[0].code.includes(JSON.stringify(importedScript)));
  await writeFile(path.join(importer.inbox, "same.autoloop-workflow"), exported.source);
  assert((await importer.scan()).packages.every(item => item.id === result.id));
  assert.equal((await destination.platform.read()).workflows.length, 2);

  envelope.workflows.at(-1).description = "第二版";
  await writeFile(path.join(importer.inbox, "new.autoloop-workflow"), JSON.stringify(envelope));
  const upgrade = (await importer.scan()).packages.find(item => item.filename === "new.autoloop-workflow");
  assert.equal(upgrade.status, "conflict");
  assert.equal(upgrade.targetId, result.id);
  await importer.apply({ ...upgrade, mode: "upgrade" });
  data = await destination.platform.read();
  assert.equal(data.workflows.find(item => item.id === result.id).draft.description, "第二版");
  assert.equal(data.workflows.find(item => item.id === result.id).enabled, false);
  await assert.rejects(importer.read("../outside.autoloop-workflow"), /文件名无效/);
});

test("same-name workflows are preserved until the user chooses a copy", async t => {
  const source = await fixture(t), destination = await fixture(t);
  const remote = { ...createWorkflow("", "code"), name: "基础开发" };
  const local = { ...createWorkflow("", "code"), name: "基础开发" };
  await source.platform.saveWorkflow({ workflow: remote });
  await destination.platform.saveWorkflow({ workflow: local });
  const exported = await exportWorkflowPackage(source.platform, remote.id);
  const packages = new WorkflowPackages(destination.platform);
  await packages.directory(packages.inbox);
  await writeFile(path.join(packages.inbox, exported.filename), exported.source);
  const conflict = (await packages.scan()).packages[0];
  assert.equal(conflict.status, "conflict");
  assert.equal((await destination.platform.read()).workflows.length, 1);
  const copied = (await packages.apply({ ...conflict, mode: "copy" })).packages[0];
  assert.equal(copied.status, "imported");
  const data = await destination.platform.read();
  assert.equal(data.workflows.find(item => item.id === local.id).draft.name, "基础开发");
  assert.match(data.workflows.find(item => item.id === copied.id).draft.name, /导入/);
  const broken = JSON.parse(exported.source);
  broken.assets.push({ name: "../escape.py", source: "pass\n" });
  await writeFile(path.join(packages.inbox, "bad.autoloop-workflow"), JSON.stringify(broken));
  assert.equal((await packages.scan()).packages.find(item => item.filename === "bad.autoloop-workflow").status, "error");
  assert.equal((await destination.platform.read()).workflows.length, 2);
});
