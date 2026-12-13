import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Platform } from "../backend/platform.mjs";
import { workflowResultFiles } from "../src/workflow-results.js";

test("a custom workflow can open only its declared completed experiment report", async t => {
  const home = await realpath(await mkdtemp(path.join(tmpdir(), "workflow-report-")));
  t.after(() => rm(home, { recursive: true, force: true }));
  const platform = new Platform({ home });
  const id = "test-run";
  const name = "实验报告.md";
  const cwd = path.join(home, "project");
  const file = path.join(cwd, "实验执行", id, name);
  const directory = path.join(platform.directory, "runs", id);
  await mkdir(directory, { recursive: true });
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "completed");
  const run = { status: "done", cwd, state: { report_path: file, report_files: [name] } };
  const save = record => writeFile(path.join(directory, "run.json"), JSON.stringify(record));
  const open = () => platform.resultFile({ id, name });
  await save(run);
  assert.match(workflowResultFiles(run, String), /data-workflow-result="实验报告.md"/);
  assert.equal(await open(), file);
  for (const invalid of [
    { ...run, status: "running" },
    { ...run, state: { report_files: [name] } },
    { ...run, state: { ...run.state, report_files: [] } },
    { ...run, state: { ...run.state, report_path: name } },
    { ...run, state: { ...run.state, report_path: path.join(cwd, "实验执行", "other", name) } }
  ]) {
    await save(invalid);
    await assert.rejects(open);
  }
  const other = "../other/" + name;
  await save({ ...run, state: { ...run.state, report_files: [other] } });
  await assert.rejects(platform.resultFile({ id, name: other }), /找不到/);
  await save(run);
  await rm(file);
  await assert.rejects(open, /移走/);
  await rm(path.dirname(file), { recursive: true });
  await writeFile(path.join(directory, name), "different run");
  await symlink(directory, path.dirname(file), "junction");
  await assert.rejects(open, /移走/);
});
