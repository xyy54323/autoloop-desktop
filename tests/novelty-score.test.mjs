import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { paperPython } from "../backend/runtime-paths.mjs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { DeskService } from "../backend/service.mjs";

const exec = promisify(execFile);
const python = paperPython();

test("novelty scores separate preliminary judgments from verified overlap", { skip: !existsSync(python) }, async () => {
  await exec(python, ["-B", "-c", `
import runpy, sys
score = runpy.run_path(sys.argv[1])["novelty_score"]
assessment = {"work_id":"paper1", "overlap":"distinct", "delta":"breakthrough", "impact":"testable", "reason":"verifiable difference", "value":10}
preliminary = score(assessment, [], False)
assert (preliminary["value"], preliminary["confidence"], preliminary["kind"]) == (8, "低", "初评")
different = {"id":"paper1", "comparison":"different", "difference":"a quote establishes the difference"}
assert score(assessment, [different], False)["value"] == 8
assert score(assessment, [different, {**different, "id":"paper2"}], True)["value"] == 10
equivalent = {**different, "comparison":"equivalent"}
assert score(assessment, [equivalent], False)["value"] == 2
assert score({}, [], False)["kind"] == "基准初评"
`, path.resolve(import.meta.dirname, "../scripts/paper-analysis/workflow.py")]);
});

test("opening a workflow result is limited to its declared saved Markdown files", async t => {
  const home = await mkdtemp(path.join(tmpdir(), "autoloop-result-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const id = "research-run";
  const runDir = path.join(home, "desk", "runs", id);
  const folder = path.join(home, "文献研究", id);
  await mkdir(runDir, { recursive: true });
  await mkdir(folder, { recursive: true });
  const name = "研究结论.md";
  const report = path.join(folder, name);
  await writeFile(report, "# 研究结论");
  await writeFile(path.join(runDir, "run.json"), JSON.stringify({
    status: "done", cwd: home, state: { report_files: [name, "逐篇论文分析.md", "../../test.exe"] },
  }));
  const platform = new DeskService({ home }).platform;
  assert.equal(await platform.resultFile({ id, name }), await realpath(report));
  await assert.rejects(platform.resultFile({ id, name: "../../test.exe" }));
  await assert.rejects(platform.resultFile({ id, name: "新颖性核查.md" }));
  await assert.rejects(platform.resultFile({ id, name: "逐篇论文分析.md" }));
});
