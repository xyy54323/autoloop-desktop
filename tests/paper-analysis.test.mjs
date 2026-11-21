import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { DeskService } from "../backend/service.mjs";
import { createWorkflow, generateWorkflowCode, validateWorkflow } from "../shared/workflows.mjs";
import { installPaperAnalysis, paperAnalysisWorkflow } from "../scripts/paper-analysis/install.mjs";
import { publishPaperProcessingReferences } from "../scripts/paper-processing/install.mjs";

const exec = promisify(execFile);
const root = path.resolve(import.meta.dirname, "..");
const python = process.env.AUTOLOOP_DESK_PYTHON || "F:/env/agent-autoloop/Scripts/python.exe";
const pdfPython = process.env.AUTOLOOP_PAPER_PYTHON || "F:/env/python/python.exe";
const script = path.join(root, "scripts/paper-analysis/workflow.py");
const translation = path.join(root, "scripts/paper-translate/workflow.py");
const agent = { id: "codex", enabled: true, callable: true };

async function temp(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "paper-analysis-"));
  t.after(() => rm(directory, { recursive: true, force: true, maxRetries: 5 }));
  return directory;
}

async function hasPdfModule(t) {
  if (!existsSync(pdfPython)) { t.skip("paper PDF Python is unavailable"); return false; }
  try { await exec(pdfPython, ["-B", "-c", "import pypdf"]); return true; }
  catch { t.skip("pypdf is unavailable"); return false; }
}

test("publishing the paper analysis keeps the old processing graph and exposes its reference list once", { skip: !existsSync(python) }, async t => {
  if (!await hasPdfModule(t)) return;
  const home = await temp(t);
  const desk = new DeskService({ home, python });
  await mkdir(path.dirname(desk.platform.file), { recursive: true });
  await writeFile(desk.platform.file, JSON.stringify({ version: 1, agents: [agent], workflows: [], workflowFolders: [] }));
  const processing = createWorkflow("", "code");
  processing.name = "论文处理";
  processing.modulePorts = { inputs: ["input"], outputs: ["output"] };
  processing.fields.push({ name: "downloaded_refs", type: "list", default: [], reducer: "replace" });
  const before = await desk.saveWorkflow({ workflow: processing, publish: true });
  const fresh = await installPaperAnalysis(desk, { pdfPython });
  assert.equal(fresh.processingUpdated, true);
  const after = await desk.platform.read();
  const prior = before.workflows[0];
  const updated = after.workflows.find(entry => entry.id === prior.id);
  assert.deepEqual(updated.draft.nodes, prior.draft.nodes);
  assert.deepEqual(updated.draft.edges, prior.draft.edges);
  assert.deepEqual(updated.published.modulePorts.outputs, ["output", "downloaded_refs"]);
  const analysis = after.workflows.find(entry => entry.id === fresh.id);
  assert.equal(analysis.enabled, true);
  assert.deepEqual(analysis.published.nodes.map(node => node.type),
    ["agent", "python", "python", "agent", "python", "agent", "agent", "python"]);
  assert(analysis.published.modulePorts.inputs.includes("downloaded_refs"));
  assert.equal((await installPaperAnalysis(desk)).existing, true);
  assert.equal(await publishPaperProcessingReferences(desk, after), false);
  assert.equal((await desk.platform.read()).revision, after.revision);
});

test("LangGraph processes five Zotero papers, preserves only source-backed claims and handles individual failures", { skip: !existsSync(python) }, async t => {
  if (!await hasPdfModule(t)) return;
  const folder = await temp(t);
  const zotero = path.join(folder, "zotero-fixture.py");
  const verifyText = "We measure precision on a held-out test collection.";
  await writeFile(zotero, `from pathlib import Path
TRANSLATIONS = {"mono": "中文版", "dual": "中英对照版"}
def normalized_doi(value):
    return value
def record(index):
    return {"key": f"REF{index:05}", "data": {"title": f"Public Benchmark Paper {index}", "DOI": f"10.1234/{index}", "itemType": "journalArticle"}}
class Zotero:
    def __init__(self, folder):
        self.folder = folder
    def get(self, route):
        if route.startswith("collections/"):
            return [record(number) for number in range(1, 6)]
        index = int(route.split("/")[1][-5:])
        if route.endswith("/children"):
            return [
                {"key": f"PDF{index:05}", "data": {"contentType": "application/pdf", "title": "全文 PDF"}},
                {"key": f"TRA{index:05}", "data": {"contentType": "application/pdf", "title": "中文版"}},
            ]
        return record(index)
    def request(self, route):
        index = int(route.split("/")[3][-5:])
        return {}, (self.folder / f"{index}.pdf").as_uri().encode()
def search(state, command):
    assert "PRIVATE" not in state["queries"]
    assert "Public Benchmark Paper" in state["queries"]
    return {"candidates": [{"id": "W456", "title": "Closest existing method", "doi": "10.1234/near", "abstract": "We stress test outside the training collection."}]}
`);
  await exec(pdfPython, ["-B", "-c", `from pathlib import Path
from pypdf import PdfWriter
from pypdf.generic import NameObject, DictionaryObject, DecodedStreamObject
import sys
folder = Path(sys.argv[1])
for index in range(1, 6):
    if index == 2:
        (folder / "2.pdf").write_bytes(b"broken PDF")
        continue
    writer = PdfWriter()
    page = writer.add_blank_page(300, 300)
    font = DictionaryObject({NameObject("/Type"): NameObject("/Font"), NameObject("/Subtype"): NameObject("/Type1"), NameObject("/BaseFont"): NameObject("/Helvetica")})
    page[NameObject("/Resources")] = DictionaryObject({NameObject("/Font"): DictionaryObject({NameObject("/F1"): font})})
    stream = DecodedStreamObject()
    stream.set_data(b"BT /F1 11 Tf 20 240 Td (${verifyText}) Tj ET")
    page[NameObject("/Contents")] = writer._add_object(stream)
    writer.write(folder / f"{index}.pdf")
`, folder]);

  const workflow = paperAnalysisWorkflow({ agentId: "codex", script, zotero, translation, pdfPython, defaultCwd: path.join(folder, "neutral") });
  assert.deepEqual(validateWorkflow(workflow, [agent]), []);
  const runner = path.join(folder, "run.py");
  const request = path.join(folder, "request.json");
  await writeFile(request, JSON.stringify({ workflow, source: generateWorkflowCode(workflow), cwd: folder, runDirectory: folder }));
  await writeFile(runner, `from workflow_runtime import WorkflowContext
from pathlib import Path
import json
import sys

request = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
class Fixture(WorkflowContext):
    def agent(self, agent, prompt, output, state, inputs, **kwargs):
        step = self.current_node.get()
        if step == "focus":
            assert "从当前工作区读取" in prompt
            return {output: "PRIVATE 项目目标是验证跨测试集泛化。"}
        if step == "analyze":
            paper = state["paper"]
            if paper["id"] == "P4":
                raise RuntimeError("模拟断网")
            quote = "${verifyText}" if paper["id"] != "P3" else "This quote never appeared on the page."
            claim = {"claim": "使用留出测试集评估精度", "page": 1, "quote": quote}
            return {output: json.dumps({"research_method": [claim], "experimental_method": [claim],
                "solved": [claim], "unsolved": [{**claim, "kind": "实验未覆盖"}]})}
        if step == "synthesize":
            assert len(state["paper_analysis"]) == 5
            valid = dict(title="跨测试集对照", project_problem="外部泛化", gap="仅有留出测试集", proposal="新增独立测试集", experiment="与原基线比较精度")
            return {output: json.dumps({"ideas": [
                {**valid, "evidence_ids": ["P3.solved.1"]},
                {**valid, "evidence_ids": ["P1.solved.1", "P5.experimental_method.1"]}
            ]})}
        return {output: json.dumps({"checks": [{"idea_id": "I1", "closest_id": "W456", "difference": "目标基线有所不同", "covered": False}]})}

scope = {}
exec(request["source"], scope)
config = {"recursion_limit": request["workflow"]["recursionLimit"]}
state = {field["name"]: field["default"] for field in request["workflow"]["fields"]}
state["downloaded_refs"] = ["zotero://select/library/items/PDF00001"]
state["zotero_refs"] = "zotero://select/library/collections/COL00001"
final = scope["build_graph"](Fixture(request), None).invoke(state, config)
print(json.dumps(final, ensure_ascii=False))
`);
  const { stdout } = await exec(python, ["-B", runner, request], {
    timeout: 45000, maxBuffer: 8_000_000, env: { ...process.env, PYTHONPATH: path.join(root, "runtime"), PYTHONIOENCODING: "utf-8" },
  });
  const lines = stdout.trim().split(/\r?\n/);
  const result = JSON.parse(lines.pop());
  const events = lines.map(line => JSON.parse(line));
  assert.equal(events.filter(event => event.type === "node_start" && event.node === "read").length, 5);
  assert.equal(result.paper_analysis.length, 5);
  assert.equal(result.paper_analysis[0].research_method[0].page, 1);
  assert.match(result.paper_analysis[1].error, /PDF 无法读取/);
  assert.match(result.paper_analysis[2].error, /没有通过原文/);
  assert.match(result.paper_analysis[3].error, /Agent 调用失败/);
  assert.equal(result.paper_analysis[4].solved[0].id, "P5.solved.1");
  assert.equal(result.innovations.length, 1);
  assert.equal(result.innovations[0].closest_work.id, "W456");
  assert.match(result.output, /本项目研究问题摘要[\s\S]*逐篇论文分析表[\s\S]*本项目候选创新点/);
  assert.doesNotMatch(result.output, /P3\.solved\.1/);
});
