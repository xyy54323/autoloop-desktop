import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { DeskService } from "../backend/service.mjs";
import { markdownResultPosts } from "../backend/feishu-cards.mjs";
import { taskRunResult } from "../backend/feishu-run-results.mjs";
import { createWorkflow, generateWorkflowCode, validateWorkflow } from "../shared/workflows.mjs";
import { workflowBounds } from "../shared/workflow-layout.mjs";
import { routeWorkflowEdges, workflowEdgeLabel } from "../shared/workflow-edge.mjs";
import { installPaperAnalysis, paperAnalysisWorkflow } from "../scripts/paper-analysis/install.mjs";
import { paperProcessingWorkflow, publishPaperProcessingReferences } from "../scripts/paper-processing/install.mjs";
import { paperWorkflow } from "../scripts/paper-download/install.mjs";
import { translationWorkflow } from "../scripts/paper-translate/install.mjs";
import { paperResearchWorkflow, upgradeInstalledPaperResearch } from "../scripts/paper-research/install.mjs";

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

test("paper analysis finds the JSON answer before completion metadata", { skip: !existsSync(python) }, async () => {
  const run = `from runpy import run_path
import json
import sys

decode = run_path(sys.argv[1])["decoded_object"]
business = {"summary": "远程实验平台", "domain": "教学"}
print(json.dumps({
    "plain": decode(json.dumps(business, ensure_ascii=False)),
    "fenced": decode(chr(96) * 3 + "json\\n" + json.dumps(business, ensure_ascii=False) + "\\n" + chr(96) * 3),
    "trailing": decode(json.dumps(business, ensure_ascii=False) + json.dumps({"action": "completion"})),
    "wrapped": decode(json.dumps({"action": "completion", "ph_1": "--",
        "taskCompletion": json.dumps(business, ensure_ascii=False)}, ensure_ascii=False)),
    "invalid": decode("这不是 JSON"),
}, ensure_ascii=False))`;
  const { stdout } = await exec(python, ["-X", "utf8", "-B", "-c", run, script], { encoding: "utf8" });
  const decoded = JSON.parse(stdout);
  assert.deepEqual(decoded, {
    plain: { summary: "远程实验平台", domain: "教学" },
    fenced: { summary: "远程实验平台", domain: "教学" },
    trailing: { summary: "远程实验平台", domain: "教学" },
    wrapped: { summary: "远程实验平台", domain: "教学" },
    invalid: {},
  });
});

test("paper analysis rejoins a JSON answer split across two Codex messages", { skip: !existsSync(python) }, async () => {
  const run = `from runpy import run_path
import json
import sys

decode = run_path(sys.argv[1])["decoded_object"]
first = '{"summary":"远程实验平台","domain":"教学",'
last = '"functions":[{"name":"上机"}]}'
answer = first + last + json.dumps({"action": "completion", "ph_1": "--"}, ensure_ascii=False)
print(json.dumps(decode(answer), ensure_ascii=False))`;
  const { stdout } = await exec(python, ["-X", "utf8", "-B", "-c", run, script], { encoding: "utf8" });
  assert.deepEqual(JSON.parse(stdout), {
    summary: "远程实验平台",
    domain: "教学",
    functions: [{ name: "上机" }],
  });
});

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
    ["agent", "python", "python", "agent", "python", "agent", "agent", "agent", "python"]);
  assert(analysis.published.modulePorts.outputs.includes("existing_contributions"));
  assert(analysis.published.modulePorts.inputs.includes("downloaded_refs"));
  assert.equal((await installPaperAnalysis(desk)).existing, true);
  assert.equal(await publishPaperProcessingReferences(desk, after), false);
  assert.equal((await desk.platform.read()).revision, after.revision);
});

test("the installer can finish a parent migration after the child has already published its new output", { skip: !existsSync(python) }, async t => {
  const home = await temp(t);
  const desk = new DeskService({ home, python });
  await mkdir(path.dirname(desk.platform.file), { recursive: true });
  await writeFile(desk.platform.file, JSON.stringify({ version: 1, agents: [agent], workflows: [] }));
  const processing = createWorkflow("", "code");
  processing.name = "论文处理";
  processing.fields.push({ name: "project", type: "string", default: "", reducer: "replace" },
    { name: "downloaded_refs", type: "list", default: [], reducer: "replace" });
  processing.modulePorts = { inputs: ["input", "project"], outputs: ["output", "downloaded_refs"] };
  const published = await desk.saveWorkflow({ workflow: processing, publish: true });
  const child = paperAnalysisWorkflow({ agentId: agent.id, script, zotero: script, translation, pdfPython, defaultCwd: home });
  const old = structuredClone(child);
  old.modulePorts.outputs = old.modulePorts.outputs.filter(name => name !== "existing_contributions");
  let settings = await desk.saveWorkflow({ workflow: old, revision: published.revision, publish: true });
  const parent = paperResearchWorkflow(published.workflows[0].published, settings.workflows.find(w => w.id === old.id).published, home);
  settings = await desk.saveWorkflow({ workflow: parent, revision: settings.revision, publish: true });
  settings = await desk.saveWorkflow({ workflow: child, revision: settings.revision, publish: true });
  assert(settings.workflows.find(w => w.id === parent.id).moduleSyncErrors?.length);
  await upgradeInstalledPaperResearch(desk);
  const ready = await desk.platform.read();
  const updated = ready.workflows.find(w => w.id === parent.id);
  assert.deepEqual(updated.errors, []);
  assert(updated.published.modules.extract.modulePorts.outputs.includes("existing_contributions"));
  assert.equal(updated.draft.nodes.find(n => n.id === "extract").outputs.existing_contributions, "existing_contributions");
  await upgradeInstalledPaperResearch(desk);
  assert.equal((await desk.platform.read()).revision, ready.revision);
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
def valid_paper_id(value):
    return value in ("W456", "W457")
def source_url(paper):
    return "https://openalex.org/" + paper["id"]
def search_summary(attempts):
    assert not attempts
    return []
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
    assert "independent benchmark" in state["queries"]
    return {"candidates": [{"id": f"W{index}", "title": f"Closest existing method {index}", "doi": f"10.1234/near{index}"} for index in (456, 457)]}
def download_open_pdf(paper, deadline, inspect):
    inspect((Path(__file__).parent / ("1.pdf" if paper["id"] == "W456" else "5.pdf")).read_bytes())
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
    writer.add_metadata({"/Title": str(index)})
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
  await writeFile(path.join(folder, "device.py"), "# prototype\ndef retry_device(): return reconnect()\n");
  await writeFile(path.join(folder, "bench.csv"), "baseline,metric,result\nFIFO,success_rate,93%\n");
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
        if step == "contributions":
            assert self.nodes[step]["workspaceAccess"] == "read"
            source = {"path":"device.py","line":2,"quote":"def retry_device(): return reconnect()"}
            experiment = {"source":{"path":"bench.csv","line":2,"quote":"FIFO,success_rate,93%"},"baseline":"FIFO","metric":"success_rate","result":"93%"}
            item = dict(title="实测设备重连", implementation="已实现重试", source=source, experiment=experiment,
                        closest_evidence_id="P1.solved.1", comparison="different", difference="设备重连与留出集基线评估场景不同", missing="增加负载场景")
            return {output:json.dumps({"items":[item, {**item,"title":"仅有实现","closest_evidence_id":"P9.fake","experiment":{**experiment,"result":"100%"}},
                {**item,"source":{**source,"line":1}}, {**item,"source":{**source,"path":"../device.py"}}]})}
        if step == "synthesize":
            assert len(state["paper_analysis"]) == 5
            assert len(state["existing_contributions"]["items"]) == 2
            valid = dict(title="跨测试集对照", project_problem="外部泛化", gap="仅有留出测试集", proposal="新增独立测试集",
                         experiment="与原基线比较精度", project_status="unimplemented", project_difference="当前项目只包含重连，没有跨集对照",
                         project_source={"path":"device.py","line":2,"quote":"def retry_device(): return reconnect()"},
                         search_terms=["independent benchmark generalization", "cross collection performance evaluation"])
            return {output: json.dumps({"ideas": [
                {**valid, "evidence_ids": ["P3.solved.1"]},
                {**valid, "project_status": "implemented", "evidence_ids": ["P1.solved.1"]},
                {**valid, "evidence_ids": ["P1.solved.1", "P5.experimental_method.1"]}
            ]})}
        return {output: json.dumps({"checks": [
            {"work_id": key, "comparison": "different", "difference": "目标基线有所不同", "page": 1, "quote": "${verifyText}"}
            for key in ("W456", "W457")] + [
            {"work_id": "W456", "comparison": "equivalent", "difference": "伪造", "page": 1, "quote": "unsupported quote"}]})}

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
  assert.deepEqual(result.innovations[0].prior_art.map(work => work.id), ["W456", "W457"]);
  assert.equal(result.innovations[0].status, "在本次检索范围内未发现等价方案");
  const [measured, implemented] = result.existing_contributions.items;
  assert.equal(measured.closest.page, 1);
  assert.equal(measured.experiment.result, "93%");
  assert.equal(implemented.experiment, null);
  assert.equal(implemented.closest, null);
  assert.match(result.output, /本项目研究问题摘要[\s\S]*逐篇论文分析表[\s\S]*本项目已有贡献[\s\S]*device\.py 第 2 行[\s\S]*bench\.csv 第 2 行[\s\S]*待验证的新机制与新颖性核查/);
  assert.doesNotMatch(result.output, /伪造/);
  assert.doesNotMatch(result.output, /P3\.solved\.1/);
});

test("direction-only input and missing papers produce distinct contribution evidence", { skip: !existsSync(pdfPython) }, async t => {
  const root = await temp(t);
  const run = `from runpy import run_path
from pathlib import Path
from types import SimpleNamespace
import json, sys
tool = run_path(sys.argv[1])
root = Path(sys.argv[2])
neutral = root / "neutral"
state = {"research_summary":"方向", "innovations":[], "paper_analysis":[], "paper_issues":[]}
context = SimpleNamespace(request={"cwd":str(neutral)})
direction = tool["contributions"](state, context, "codex", "", str(neutral))
assert "只提供了研究方向" in tool["report"]({**state, **direction})["output"]
context.request["cwd"] = str(root)
(root/"prototype.txt").write_text("Implemented device reconnection", encoding="utf-8")
context.agent = lambda *args: {"paper_draft":json.dumps({"items":[{"title":"重连","implementation":"已实现重连","source":{"path":"prototype.txt","line":1,"quote":"Implemented device reconnection"},"closest_evidence_id":"unknown","difference":"不可验证"}]})}
project = tool["contributions"](state,context,"codex","",str(neutral))
assert len(project["existing_contributions"]["items"]) == 1
report = tool["report"]({**state,**project})["output"]
assert "文献差异待核对" in report and "对比效果仍需验证" in report and "不可验证" not in report
`;
  await exec(pdfPython, ["-B", "-c", run, script, root]);
});

test("published literature research downloads, translates and analyzes local PDFs with Zotero unavailable", { skip: !existsSync(python) }, async t => {
  if (!await hasPdfModule(t)) return;
  const home = await temp(t);
  const workspace = path.join(home, "项目工作区");
  const neutral = path.join(home, "desk", "paper-analysis-workspace");
  await mkdir(workspace);
  await mkdir(neutral, { recursive: true });
  await writeFile(path.join(workspace, "prototype.txt"), "Uses isolated device sessions\n");
  await writeFile(path.join(workspace, "camera.vue"), "<button>Open assigned camera</button>\n");
  await writeFile(path.join(workspace, "historical.md"), "The previous implementation used a shared embedded controller.\n");
  await writeFile(path.join(workspace, "applied-tests.md"), "Two isolated device sessions passed the hardware test.\n");
  await writeFile(path.join(workspace, "switch.c"), "void switch_peripheral(void) { inhibit(); set_address(); enable(); }\n");
  const desk = new DeskService({ home, python });
  await writeFile(desk.platform.file, JSON.stringify({ version: 1, agents: [agent, { ...agent, id: "dsh" }], workflows: [] }));
  const download = paperWorkflow("codex", path.join(root, "scripts/paper-download/workflow.py"));
  download.modulePorts = { inputs: ["input", "project"], outputs: ["output", "downloaded_refs"] };
  const translate = translationWorkflow({ script: translation, zotero: script, bridge: "unused" });
  translate.modulePorts = { inputs: ["input"], outputs: ["output"] };
  const analysis = paperAnalysisWorkflow({ agentId: "codex", script, zotero: script, translation, pdfPython, defaultCwd: neutral });
  let settings = await desk.platform.read();
  const publish = async draft => { settings = await desk.saveWorkflow({ revision: settings.revision, workflow: draft, publish: true }); };
  const published = id => settings.workflows.find(w => w.id === id).published;
  for (const item of [download, translate, analysis]) await publish(item);
  const processing = paperProcessingWorkflow(published(download.id), published(translate.id));
  await publish(processing);
  const research = paperResearchWorkflow(published(processing.id), published(analysis.id), neutral);
  await publish(research);
  await upgradeInstalledPaperResearch(desk);
  settings = await desk.platform.read();
  const workflow = published(research.id);
  const processingId = workflow.nodes.find(item => item.id === "process_papers").moduleId;
  const upgradedProcessing = settings.workflows.find(item => item.id === processingId).published;
  const downloadId = upgradedProcessing.nodes.find(item => item.id === "download").moduleId;
  const upgradedDownload = settings.workflows.find(item => item.id === downloadId).published;
  assert.equal(upgradedDownload.nodes.find(item => item.id === "screen").agentId, "codex");
  assert.equal(upgradedDownload.nodes.find(item => item.id === "save").agentId, "codex");
  const toolDirectory = path.join(home, "desk", "workflow-tools");
  const toolReferences = [...new Set(JSON.stringify(workflow).match(
    /paper_(?:download|research_export)_[0-9a-f]{16}\.py/g,
  ) || [])];
  assert(toolReferences.some(name => name.startsWith("paper_download_")));
  assert(toolReferences.some(name => name.startsWith("paper_research_export_")));
  for (const name of toolReferences) {
    const source = name.startsWith("paper_download_")
      ? path.join(root, "scripts", "paper-download", "workflow.py")
      : path.join(root, "scripts", "paper-research", "export.py");
    assert.deepEqual(
      await readFile(path.join(toolDirectory, name)),
      await readFile(source),
      "published workflows must reference the current installer tool",
    );
  }
  const destinations = id => workflow.edges.filter(edge => edge.source === id).map(edge => edge.target);
  assert.deepEqual(destinations("choose_research_mode"), ["read_project", "define_direction"]);
  assert.deepEqual(destinations("read_project"), ["inspect_function_methods"]);
  assert.deepEqual(destinations("inspect_function_methods"), ["plan_search"]);
  assert.deepEqual(destinations("define_direction"), ["plan_search"]);
  assert.deepEqual(destinations("review_search_plan"), ["process_papers", "revise_search"]);
  assert.deepEqual(destinations("revise_search"), ["review_search_plan"]);
  assert(!workflow.nodes.some(node => ["approve_search", "end_research"].includes(node.id)));
  const diagramNodes = [
    { id: "__start__", ...workflow.positions.start, width: 90, height: 54 },
    ...workflow.nodes.map(item => ({ ...item, width: 190, height: 86 })),
    { id: "__end__", ...workflow.positions.end, width: 90, height: 54 },
  ];
  const byNode = new Map(diagramNodes.map(item => [item.id, item]));
  const conditional = new Set(workflow.edges.filter(edge => edge.condition).map(edge => edge.source));
  const diagramEdges = workflow.edges.map(edge => ({ ...edge, source: byNode.get(edge.source), target: byNode.get(edge.target),
    label: workflowEdgeLabel(edge, conditional.has(edge.source)) }));
  const bounds = workflowBounds(diagramNodes, routeWorkflowEdges(diagramNodes, diagramEdges));
  assert((bounds.right - bounds.left) * .5 <= 1014 && (bounds.bottom - bounds.top) * .5 <= 549);
  assert.equal(byNode.get("read_project").x, byNode.get("define_direction").x);
  assert(byNode.get("define_direction").y - byNode.get("read_project").y - 86 >= 64);
  const publishedProcessing = workflow.modules.process_papers;
  assert(publishedProcessing.modules.download.nodes.some(n => n.name === "下载原文到工作区"));
  assert.equal(workflow.modules.extract.nodes.find(n => n.id === "verify").name, "新颖性检查");
  assert.deepEqual(publishedProcessing.modules.translate.nodes.map(n => n.id),
    ["resolve", ...Array.from({ length: 8 }, (_, index) => `paper_${index + 1}`), "archive"]);
  assert(!publishedProcessing.edges.some(e => e.feedback));
  await upgradeInstalledPaperResearch(desk);
  assert.equal((await desk.platform.read()).revision, settings.revision);
  const moved = structuredClone(settings.workflows.find(item => item.id === research.id).draft);
  moved.nodes.find(item => item.id === "read_project").y -= 25;
  moved.nodes.find(item => item.id === "read_project").readSharedContext = true;
  moved.nodes.find(item => item.id === "plan_search").readSharedContext = false;
  moved.nodes.find(item => item.id === "revise_search").contextKey = crypto.randomUUID();
  moved.edges.find(item => item.id === "prepare-read_project").lineStyle = "orthogonal";
  await publish(moved);
  const movedRevision = settings.revision;
  await upgradeInstalledPaperResearch(desk);
  assert.equal((await desk.platform.read()).revision, movedRevision, "migration preserves diagram editing and Agent context settings");

  const pdf = path.join(home, "sample.pdf");
  const quote = "We measure precision only on a single held-out test collection.";
  await exec(pdfPython, ["-B", "-c", `from pypdf import PdfWriter
from pypdf.generic import NameObject, DictionaryObject, DecodedStreamObject
import sys
w = PdfWriter()
p = w.add_blank_page(300,300)
f = DictionaryObject({NameObject("/Type"):NameObject("/Font"),NameObject("/Subtype"):NameObject("/Type1"),NameObject("/BaseFont"):NameObject("/Helvetica")})
p[NameObject("/Resources")] = DictionaryObject({NameObject("/Font"):DictionaryObject({NameObject("/F1"): f})})
s = DecodedStreamObject()
s.set_data(b"BT /F1 11 Tf 20 240 Td (${quote}) Tj ET")
p[NameObject("/Contents")] = w._add_object(s)
w.write(sys.argv[1])`, pdf]);
  const request = path.join(home, "request.json");
  const runner = path.join(home, "run.py");
  const runDirectory = path.join(home, "desk", "runs", "workspace-fixture");
  await mkdir(runDirectory, { recursive: true });
  await writeFile(request, JSON.stringify({ workflow, source: generateWorkflowCode(workflow), cwd: workspace,
    session: "workspace-fixture", runDirectory, approvalCommentsField: "approval_comments" }));
  await writeFile(runner, `import json, runpy, sys
from pathlib import Path
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.types import Command
import workflow_runtime as runtime
raw = Path(sys.argv[2]).read_bytes()
mode = sys.argv[3]
real = runpy.run_path
queries_used = []
novelty_queries = []
reviewed_terms = {}
agent_steps = []
def denied(*args):
    raise AssertionError("Zotero was called")
def recipes(file):
    tool = real(file)
    name = Path(file).name
    if name.startswith("paper_download_") or "paper-download" in str(file):
        tool["Zotero"] = denied
        tool["workspace_publication_range"] = lambda state: state.get("publication_range") or {"start":"2023-11-22","end":"2026-11-22"}
        papers = [{"id":"P1234567890abcdef12345678", "title":"Open embedded lab", "doi":"10.1234/example", "date":"2025-05-01", "pdf_url":"https://example.org/paper.pdf"},
                  {"id":"W5678", "title":"Unavailable paper", "doi":"10.1234/missing", "date":"2025-05-01", "pdf_url":""},
                  {"id":"W9999", "title":"Older paper", "doi":"10.1234/older", "date":"2020-05-01", "pdf_url":"https://example.org/old.pdf"}]
        if mode == "empty":
            papers = []
        def novelty_search(state, *args):
            assert mode == "supported" and queries_used
            assert state["publication_range"] == {"start":"2023-11-22","end":"2026-11-22"}
            assert "queries" not in state
            novelty_queries.extend(row["query"] for row in state["reviewed_search"]["queries"])
            expected_novelty_queries = [term for target, term in reviewed_terms.items() if target in ("F1", "M1")]
            if len(novelty_queries) == len(expected_novelty_queries):
                assert novelty_queries == expected_novelty_queries
            return {"candidates":[{"id":"Pabcdef1234567890abcdef12","title":"Nearest lab work","doi":"",
                "link":"https://dblp.org/rec/conf/lab/nearest","pdf_url":"https://example.org/nearest.pdf"}],
                "failed_queries":[],"search_timed_out":False,
                "search_attempts":[{"query":novelty_queries[0],"sources":[
                    {"source":"Semantic Scholar","status":"error","reason":"HTTP 429"},
                    {"source":"DBLP","status":"ok","count":1}]}]}
        tool["search"] = novelty_search
        def live_search(state, *args):
            assert not queries_used
            queries_used.extend(row["query"] for row in state["reviewed_search"]["queries"])
            reviewed_terms.update((row["target"], row["query"]) for row in state["reviewed_search"]["queries"])
            assert state["queries"] == "[]"
            return {"candidates":papers,"failed_queries":[],"search_timed_out":False,"search_note":"",
                    "publication_range":{"start":"2023-11-22","end":"2026-11-22"}}
        tool["search_workspace_papers"] = live_search
        def open_pdf(paper, deadline, inspect):
            if not paper["pdf_url"]:
                raise ValueError("缺少开放 PDF")
            inspect(raw)
            return raw, paper["pdf_url"]
        tool["download_open_pdf"] = open_pdf
    if name.startswith("paper_translate_"):
        def fragment(source, scratch, *args, paper_key):
            assert source.read_bytes() == raw
            assert scratch.name == "paper-" + paper_key
            scratch.mkdir(exist_ok=True)
            out = {}
            for mode in ["mono", "dual"]:
                path = scratch / (mode + ".pdf")
                path.write_bytes(raw)
                out[mode] = str(path)
            return out
        tool["translate_fragments"] = fragment
    return tool
runpy.run_path = recipes
class Fixture(runtime.WorkflowContext):
    def agent(self, aid, prompt, output, state, inputs, **kwargs):
        step = self.current_node.get()
        agent_steps.append(step)
        source = {"path":"prototype.txt","line":1,"quote":"Uses isolated device sessions"}
        camera = {"path":"camera.vue","line":1,"quote":"<button>Open assigned camera</button>"}
        historical = {"path":"historical.md","line":1,"quote":"The previous implementation used a shared embedded controller."}
        test = {"path":"applied-tests.md","line":1,"quote":"Two isolated device sessions passed the hardware test."}
        switch = {"path":"switch.c","line":1,"quote":"inhibit(); set_address(); enable();"}
        if step in ("read_project", "define_direction"):
            assert not queries_used
            expected = request["runDirectory"] if step == "define_direction" else request["cwd"]
            assert kwargs["cwd"] == expected
            if step == "read_project":
                assert kwargs["run_session"] == "paper-research-project"
                assert {"path":"prototype.txt","lines":[{"line":1,"text":"Uses isolated device sessions"}]} in state["project_excerpts"]
                assert "camera.vue" in {entry["path"] for entry in state["project_excerpts"]}
                functions = [
                    {"name":"连接独占实验位","actor":"学生","outcome":"进入隔离会话","source":source,
                     "validation":"实机已验证","test_source":test},
                    {"name":"查看分配的摄像头","actor":"学生","outcome":"观察实验画面","source":camera,
                     "validation":"实机已验证","test_source":{**test,"quote":"Video test not in file"}},
                    {"name":"证据缺失的功能","actor":"学生","outcome":"观察实验画面","source":{**source,"quote":"Missing source"}},
                ]
            else:
                assert "project_excerpts" not in state
                assert "run_session" not in kwargs
                functions = []
            return {output:json.dumps({"summary":"研究远程实验","domain":"远程设备实验","functions":functions})}
        if step == "inspect_function_methods":
            assert not queries_used and kwargs["cwd"] == request["cwd"]
            assert kwargs["run_session"] == "paper-research-project"
            assert {function["id"] for function in state["functions"]} == {"F1", "F2"}
            methods = [
                {"name":"会话隔离","problem":"避免实验互相干扰","mechanism":"按设备会话隔离",
                 "variant":"current","source":{**source,"line":2}},
                {"name":"共享控制器","problem":"调度实验会话","mechanism":"使用共享嵌入式控制器",
                 "variant":"historical","source":historical},
            ]
            return {output:json.dumps({"results":[
                {"function_id":"F999","methods":methods},
                {"function_id":"F2","methods":[{**methods[0],"source":{**source,"quote":"Missing source"}}]},
                {"function_id":"F1","methods":methods},
            ]})}
        if step in ("plan_search", "revise_search"):
            assert not queries_used
            correction = step == "revise_search" and kwargs["cwd"] == request["cwd"]
            if correction:
                if "functions" in state:
                    assert kwargs["run_session"] == "paper-research-project"
                    assert [function["id"] for function in state["functions"]] == ["F3"]
                    return {output:json.dumps({"results":[{"function_id":"F3",
                        "methods":[{"name":"分阶段切换","problem":"避免误接通",
                                    "mechanism":"先关断再改址后接通","variant":"current","source":switch}]}]})}
                assert state["feedback"] == "revised scope"
                return {output:json.dumps({"function_updates":[
                    {"id":"F1","outcome":"同时保持两名学生的独立会话","source":test},
                    {"name":"切换真实外设","actor":"学生","outcome":"切换到指定外设","source":switch},
                ],"method_updates":[{"id":"M1","mechanism":"按独立硬件会话分配","source":test}]})}
            if mode == "direction":
                assert not state["basis"]["methods"]
                targets = ["方向"]
            else:
                revised = step == "revise_search"
                assert [item["id"] for item in state["basis"]["methods"]] == (["M1", "M2", "M3"] if revised else ["M1", "M2"])
                assert state["basis"]["methods"][0]["source"]["line"] == 1
                assert [item["id"] for item in state["basis"]["functions"]] == (["F1", "F2", "F3"] if revised else ["F1", "F2"])
                assert "validation" not in state["basis"]["functions"][1]
                targets = ["领域", "F1", "F2", "M1", "M2"]
            if mode == "incomplete":
                return {output:'{"queries":[]}'}
            if step == "plan_search" and mode == "supported" and "validation_errors" not in state:
                targets = targets[:1]
            feedback = state.get("feedback", "")
            if step == "revise_search":
                targets.remove("F2")
                targets.extend(["F3", "M3"])
                assert state["basis"]["methods"][0]["mechanism"] == "按独立硬件会话分配"
            result = {"queries":[{"target":target,"query":f"public query {i} " + feedback,
                "include":"直接对应设备实验或机制","exclude":"仅远程教学"} for i, target in enumerate(targets)]}
            if step == "revise_search":
                assert feedback == "revised scope"
                assert state["previous_plan"]["queries"][0]["query"] == "public query 0"
                assert state["mode"] == state["previous_plan"]["mode"] == "结合当前项目"
                result["summary"] = "根据意见更新研究问题"
                result["function_ids"] = ["F1", "F3"]
            return {output:json.dumps(result)}
        if step == "screen":
            assert queries_used
            target = "方向" if mode == "direction" else "M1"
            return {output:json.dumps({"matches":[{"id":key,"target":target,"reason":"可对照独立设备会话"}
                for key in ("P1234567890abcdef12345678","W5678","W9999")]})}
        if step == "save":
            assert output == "download_recovery"
            assert [item["paper_id"] for item in state["failures"]] == ["W5678"]
            return {output:'[]'}
        if step == "analyze":
            assert state["paper"]["link"].endswith(".pdf")
            claim = {"page":1,"claim":"使用留出测试集","quote":"${quote}"}
            limits = [{**claim,"claim":"缺少跨测试集验证","kind":"实验未覆盖"}]
            if mode == "inconclusive":
                limits[0]["quote"] = "Quote absent from the full text"
            if mode == "supported":
                limits.append({**claim,"claim":"别的实验的不足","kind":"实验未覆盖"})
            return {output:json.dumps({"research_method":[{**claim,"claim":"搭建一个网页"}],"experimental_method":[claim],"unsolved":[*limits,
                {**claim,"claim":"模型推断的不足","kind":"分析推断"}],
                "solved":[{**claim,"claim":"测得当前样本集的精确率"}]})}
        if step == "contributions":
            assert mode != "direction"
            assert "禁止评价项目不足" in prompt
            items = [{"title":"会话级隔离","method_kind":"method_improvement","impact":"防止不同学生的任务互相干扰",
                      "implementation":"按设备会话隔离实验", "source":source,
                      "closest_evidence_id":"P1.unsolved.1" if mode == "supported" else "P9.invented",
                      "comparison":"与论文机制存在差异","difference":"验证单位落实到独立设备会话","missing":"项目整改建议"}]
            matched = {"evidence_id":"P1.unsolved.1","relation":"同样面向独立设备会话","source":source}
            small = {**items[0], "title":"按钮改名", "method_kind":"configuration"}
            return {output:json.dumps({"items":[small,*items],"method_comparisons":[
                {"method_id":"M1","evidence_id":"P1.experimental_method.1","paper_method":"使用留出测试集","difference":"执行环境不同"},
            ],"project_comparisons":[
                matched, {**matched,"evidence_id":"P1.unsolved.2","source":{**source,"line":2}},
                {**matched,"evidence_id":"P999.unsolved.1"},
            ]})}
        if step == "synthesize":
            if mode in ("reuse", "direction"):
                if mode == "direction":
                    assert kwargs["cwd"] == request["runDirectory"]
                return {output:'{"ideas":[]}'}
            assert mode == "supported"
            idea = {"title":"跨环境对照","method_kind":"new_method","impact":"检查方法能否在独立设备之间迁移",
                    "proposal":"在独立设备会话间对照同一机制的迁移效果。第二句不进入正文。",
                    "evidence_ids":["P1.unsolved.1"],"project_status":"unimplemented",
                    "project_difference":"现有代码按会话隔离", "project_source":source,
                    "experiment":"用同一个固件对比单板会话和跨板会话任务成功率",
                    "search_terms":["remote embedded labs", "isolated experiment sessions"]}
            return {output:json.dumps({
                "unimplemented_ideas":[
                    {**idea,"title":"只援引研究方法","evidence_ids":["P1.research_method.1"]},
                    {**idea,"title":"与项目无关的机制","evidence_ids":["P1.unsolved.2"]},
                    {**idea,"title":"项目依据无效","project_source":{**source,"line":2}},
                    {**idea,"title":"换个按钮","method_kind":"feature"},
                    idea,
                ],
                "implemented_ideas":[
                    {**idea,"title":"会话级隔离","project_status":"implemented",
                     "proposal":"按设备会话隔离实验","project_difference":"论文未覆盖按设备会话隔离",
                     "evidence_ids":["P1.unsolved.1"]},
                ],
            })}
        if step == "verify":
            assert mode == "supported" and novelty_queries
            assert [paper["id"] for paper in state["public_papers"]] == ["Pabcdef1234567890abcdef12"]
            work = "Pabcdef1234567890abcdef12"
            return {output:json.dumps({"checks":[{"work_id":work,"page":1,"quote":"${quote}",
                "comparison":"different","difference":"对照文献只评估单一留出集"}],
                "assessment":{"work_id":work,"overlap":"partial","delta":"incremental",
                              "impact":"testable","reason":"独立设备会话可以通过对照实验核对"}})}
        raise AssertionError(step)
runtime.WorkflowContext = Fixture
request = json.loads(Path(sys.argv[1]).read_text(encoding="utf8"))
if mode != "supported":
    request["runDirectory"] += "-" + mode
scope = {}
exec(request["source"],scope)
initial = {field["name"]:field["default"] for field in request["workflow"]["fields"]}
initial["input"] = "remote embedded labs"
if mode == "reuse":
    archive = Path(request["cwd"]) / "文献研究" / "older-run" / "论文" / "W1234"
    archive.mkdir(parents=True, exist_ok=True)
    original = archive / "原文.pdf"
    original.write_bytes(raw)
    (archive / "文献信息.json").write_text(json.dumps({"title":"Reused original","doi":"10.1234/example"}),encoding="utf8")
    initial["reuse_papers"] = [{"path":str(original), "date":"2025-05-01"}]
graph = scope["build_graph"](Fixture(request),InMemorySaver())
config = {"recursion_limit":500, "configurable":{"thread_id":mode}}
first = graph.invoke(initial, config)
assert first["__interrupt__"][0].value["node"] == "choose_research_mode"
assert first["__interrupt__"][0].value["options"] == ["结合当前项目", "仅按研究方向"]
assert not queries_used
selection = "仅按研究方向" if mode == "direction" else "结合当前项目"
if mode == "incomplete":
    try:
        graph.invoke(Command(resume={"chosen":selection}), config)
    except ValueError as error:
        assert "未通过送审前校验" in str(error)
        assert agent_steps.count("plan_search") == 2 and not queries_used
        print(json.dumps({"blocked_before_review": True}))
        sys.exit()
    raise AssertionError("An incomplete plan reached approval")
prepared = graph.invoke(Command(resume={"chosen":selection}), config)
assert prepared["__interrupt__"][0].value["node"] == "review_search_plan"
assert prepared["__interrupt__"][0].value["options"] == ["批准检索", "退回修改"]
assert not queries_used
if mode == "supported":
    initial_steps = ["read_project", "inspect_function_methods", "plan_search"]
    assert agent_steps == initial_steps
    assert {row["target"] for row in prepared["proposed_search"]["queries"]} == {"领域"}
    assert prepared["proposed_search"]["functions"][0]["validation"] == "实机已验证"
    unchanged = graph.invoke(Command(resume={"chosen":"退回修改"}), config)
    assert unchanged["proposed_search"] == prepared["proposed_search"]
    assert "填写要修改的内容" in unchanged["output"]
    assert not queries_used and "revise_search" not in agent_steps
    prepared = graph.invoke(Command(resume={"chosen":"退回修改", "text":"revised scope"}), config)
    assert prepared["__interrupt__"][0].value["node"] == "review_search_plan"
    assert "revised scope" in prepared["output"]
    assert prepared["proposed_search"]["summary"] == "根据意见更新研究问题"
    assert agent_steps == [*initial_steps, "revise_search", "revise_search", "revise_search"]
    assert prepared["proposed_search"]["active_functions"] == ["F1", "F3"]
    assert prepared["proposed_search"]["functions"][0]["outcome"] == "同时保持两名学生的独立会话"
    assert "validation" not in prepared["proposed_search"]["functions"][0]
    assert {row["target"] for row in prepared["proposed_search"]["queries"]} == {"领域", "F1", "F3", "M1", "M2", "M3"}
    assert not queries_used
final = graph.invoke(Command(resume={"chosen":"批准检索"}), config)
assert "__interrupt__" not in final
assert queries_used == list(dict.fromkeys(row["query"] for row in prepared["proposed_search"]["queries"]))
assert bool(novelty_queries) == (mode == "supported")
print(json.dumps(final,ensure_ascii=False))
`);
  const run = async mode => {
    const { stdout } = await exec(python, ["-B", runner, request, pdf, mode], {
      timeout: 45000, maxBuffer: 4_000_000, env: { ...process.env, PYTHONPATH: path.join(root, "runtime"), PYTHONIOENCODING: "utf-8" },
    });
    return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
  };
  const state = await run("supported");
  const folder = path.join(workspace, "文献研究", "workspace-fixture");
  assert.equal(state.report_path, path.join(folder, "研究结论.md"));
  const reportFiles = ["研究结论.md", "逐篇论文分析.md", "新颖性核查.md", "论文与译稿清单.md"];
  assert.deepEqual(state.report_files, reportFiles);
  const parts = await Promise.all(reportFiles.map(name => readFile(path.join(folder, name), "utf8")));
  const reportText = parts.join("\n");
  assert.match(parts[3], /\[原文\].*\[中文版\].*\[中英对照版\]/);
  assert.doesNotMatch(parts[0], /## 逐篇论文分析|## 新颖性检查|证据不足/);
  assert.equal(state.output, "文献研究已完成，已生成 4 份结果文件。请在任务执行详情中打开。");
  assert.deepEqual(state.downloaded_refs, [path.join(folder, "论文", "P1234567890abcdef12345678", "原文.pdf")]);
  assert.equal(state.paper_analysis[0].research_method[0].page, 1);
  const content = await readFile(pdf);
  for (const label of ["原文", "中文版", "中英对照版"])
    assert.deepEqual(await readFile(path.join(folder, "论文", "P1234567890abcdef12345678", label + ".pdf")), content);
  assert.match(state.processing_summary, /缺少开放 PDF/);
  assert.match(state.processing_summary, /目标 30 篇，已保存 1 篇有效原文。未达标，缺 29 篇/);
  assert.equal(state.innovations[0].status, "待核查");
  assert.deepEqual(state.innovations[0].prior_art.map(work => [work.id, work.page, work.comparison]), [["Pabcdef1234567890abcdef12", 1, "different"]]);
  assert.equal(state.innovations[0].verification_queries.length, 2);
  assert.deepEqual(state.innovations[0].novelty_score, {
    value: 6, confidence: "中", kind: "核查评分", work_id: "Pabcdef1234567890abcdef12",
    overlap: "partial", delta: "incremental", impact: "testable", reason: "独立设备会话可以通过对照实验核对",
  });
  assert.match(parts[0], /## 项目功能、技术与文献对照[\s\S]*F1 · 连接独占实验位[\s\S]*M1 · 会话隔离[\s\S]*执行环境不同/);
  assert.match(parts[0], /M2 · 共享控制器\*\* · 历史方案/);
  assert.match(parts[0], /F2 · 查看分配的摄像头[\s\S]*本轮未纳入检索/);
  assert.match(parts[0], /F3 · 切换真实外设[\s\S]*M3 · 分阶段切换[\s\S]*本轮未取得直接对应的论文原文/);
  assert.match(parts[0], /对应功能：连接独占实验位/);
  const reviewed = await readFile(path.join(folder, "检索方案.md"), "utf8");
  assert.match(reviewed, /F1 连接独占实验位 · 纳入检索[\s\S]*F2 查看分配的摄像头 · 本轮未纳入检索/);
  assert.match(reviewed, /F1 连接独占实验位[\s\S]*有实现依据，实测待核对/);
  assert.match(parts[0], /对比单板会话和跨板会话任务成功率/);
  assert.match(parts[1], /## 逐篇论文分析\n\n发表日期范围 .+ 至 .+。\n\n本轮共 1 篇/);
  assert.match(parts[1], /\| 论文 \| 发表日期 \| 原文核对 \| 解决了什么问题 \| 研究方法 \| 实验方法 \| 未解决的问题 \| 纳入依据 \|/);
  assert.match(parts[1], /\[P1 · Open embedded lab\]\(https:\/\/doi\.org\/10\.1234\/example\)/);
  assert.match(parts[1], /测得当前样本集的精确率（PDF 第 1 页）[^\n]*\|/);
  assert.match(parts[1], /使用留出测试集（PDF 第 1 页）[^\n]*\|/);
  assert.match(parts[1], /缺少跨测试集验证（PDF 第 1 页）[^\n]*\|/);
  assert.match(parts[0], /## 我的创新点\n\n- \*\*会话级隔离\*\*.*按设备会话隔离实验/);
  assert.match(parts[0], /## 待实现研究方向\n\n- \*\*跨环境对照\*\*.*在独立设备会话间对照同一机制/);
  assert.doesNotMatch(parts[0], /## 待实现研究方向\n\n(?:(?!## ).)*已实现的会话快照/s);
  assert.match(parts[2], /## 新颖性检查[\s\S]*跨环境对照\*\* · 查新未完成[\s\S]*6\/10[\s\S]*Nearest lab work[\s\S]*PDF 第 1 页/);
  assert.match(parts[2], /Semantic Scholar 请求失败（HTTP 429）.*DBLP 1 篇/);
  assert.match(parts[2], /Nearest lab work\]\(https:\/\/dblp\.org\/rec\/conf\/lab\/nearest\)/);
  assert.doesNotMatch(reportText, /与项目无关的机制|只援引研究方法|已有同类方案|项目依据无效|项目整改建议|待研究|待核查|第二句|按钮改名|换个按钮/);
  const { summary } = taskRunResult({ state: "done", summary: "" }, { state: "done", summary: state.output });
  assert.equal(summary, state.output);
  assert.deepEqual(markdownResultPosts(summary, 1), []);

  await assert.rejects(
    run("empty"),
    error => /文献下载失败，未取得任何论文原文/.test(error.stderr || error.message),
  );
  for (const mode of ["inconclusive", "reuse"]) {
    const result = await run(mode);
    assert.deepEqual(result.report_files, reportFiles);
    const table = await readFile(path.join(path.dirname(result.report_path), "逐篇论文分析.md"), "utf8");
    assert.match(table, /本轮共 1 篇/);
    assert.doesNotMatch(table, /模型推断的不足|跨环境对照|会话级隔离/);
    if (mode !== "reuse") assert.doesNotMatch(table, /缺少跨测试集验证/);
    assert.equal(result.downloaded_refs.length, 1);
    if (mode === "reuse") {
      assert.equal(result.paper_analysis[0].title, "Reused original");
      assert.equal(result.paper_analysis[0].date, "2025-05-01");
      assert.match(result.processing_summary, /沿用原文/);
    }
  }
  const direction = await run("direction");
  const directionReport = await readFile(direction.report_path, "utf8");
  assert.match(directionReport, /## 文献空白/);
  assert.doesNotMatch(directionReport, /项目技术方法对照|项目功能、技术与文献对照|我的创新点/);
  assert.equal(direction.proposed_search.mode, "仅按研究方向");
  assert.equal((await run("incomplete")).blocked_before_review, true);
});

test("a checkpoint's previous-run originals keep their metadata and links in the new report", { skip: !existsSync(python) }, async t => {
  const folder = await temp(t);
  const exportScript = path.join(root, "scripts/paper-research/export.py");
  await exec(python, ["-B", "-c", `
import json, runpy, sys
from pathlib import Path
from types import SimpleNamespace
recipe = runpy.run_path(sys.argv[1])
base = Path(sys.argv[2]).resolve()
workspace = base / "desk" / "paper-analysis-workspace"
workspace.mkdir(parents=True)
previous = base / "文献研究" / "previous-run" / "论文" / "W123"
previous.mkdir(parents=True)
source = previous / "原文.pdf"
source.write_bytes(b"%PDF-1.4")
(previous / "中文版.pdf").write_bytes(b"%PDF-1.4")
info = {"title": "Prior embedded lab", "doi": "10.1234/reused", "date": "2025-05-01",
        "research_matches": {"M1": "verified mechanism"}}
(previous / "文献信息.json").write_text(json.dumps(info), encoding="utf8")
context = SimpleNamespace(request={"cwd": str(workspace), "session": "new-run",
                                   "runDirectory": str(base / "desk" / "runs" / "new-run")})
state = {"downloaded_refs": [str(source)], "paper_files": [{"title": "Stale manifest", "files": []}],
         "report_sections": {"conclusion": "# Summary", "analysis": "## 逐篇论文分析", "novelty": "# Novelty"}}
paper, = recipe["prepare_local"](state, context, workspace)["paper_queue"]
assert all(paper[key] == value for key, value in info.items())
result = recipe["export_report"](state, context, workspace)
manifest = (Path(result["report_path"]).parent / "论文与译稿清单.md").read_text(encoding="utf8")
assert "Stale manifest" not in manifest and info["title"] in manifest
assert "[原文](../previous-run/" in manifest and "[中文版](../previous-run/" in manifest
assert "本轮未取得中英对照版" in manifest
assert len(result["report_files"]) == 4
foreign = base / "outside.pdf"
foreign.write_bytes(b"%PDF-1.4")
untrusted = recipe["prepare_local"]({"downloaded_refs": [str(foreign)]}, context, workspace)
assert not untrusted["paper_queue"] and untrusted["paper_issues"]
`, exportScript, folder]);
});

test("paper research fails instead of reporting success when no translation was saved", { skip: !existsSync(python) }, async t => {
  const folder = await temp(t);
  const exportScript = path.join(root, "scripts/paper-research/export.py");
  await exec(python, ["-B", "-c", `
import runpy, sys
from pathlib import Path

workspace = runpy.run_path(sys.argv[1])
root = Path(sys.argv[2])
source = root / "原文.pdf"
source.write_bytes(b"%PDF-1.7\\n%%EOF\\n")
state = {"papers": [{"key": "P1", "path": str(source), "title": "Paper"}], "lookup_errors": []}
context = type("Context", (), {"request": {"runDirectory": str(root / "run")}})()
recipe = {"CONCURRENCY": 1, "translate_fragments": lambda *args, **kwargs: (_ for _ in ()).throw(RuntimeError("Agent 执行超时"))}
try:
    workspace["translate_local_queue"](state, context, recipe, [], "")
except RuntimeError as error:
    assert "论文翻译失败" in str(error) and "1 篇" in str(error), str(error)
    print("translation failure ok")
else:
    raise AssertionError("zero translations did not fail")
`, exportScript, folder]);
});

test("paper translation gives each fragment enough time and fails the Agent first", { skip: !existsSync(python) }, async t => {
  const folder = await temp(t);
  await exec(python, ["-B", "-c", `
import runpy, sys

tool = runpy.run_path(sys.argv[1])
agent_minutes = tool["SEGMENT_AGENT_TIMEOUT_MINUTES"]
worker_seconds = tool["SEGMENT_WORKER_TIMEOUT_SECONDS"]
# pdf2zh_next rejects --clitranslator-timeout above 300, so stay inside it.
assert worker_seconds <= 300, worker_seconds
assert agent_minutes * 60 < worker_seconds, (agent_minutes, worker_seconds)
assert agent_minutes >= 4, agent_minutes
source = open(sys.argv[1], encoding="utf-8").read()
assert '"--clitranslator-timeout", str(SEGMENT_WORKER_TIMEOUT_SECONDS)' in source
assert "timeout=SEGMENT_AGENT_TIMEOUT_MINUTES" in source
assert "timeout=5," not in source and '"180"' not in source
print("segment timeouts ok")
`, translation], { cwd: folder });
});

test("paper research rejects a report when every paper failed evidence verification", { skip: !existsSync(python) }, async t => {
  const folder = await temp(t);
  await exec(python, ["-B", "-c", `
import runpy, sys

tool = runpy.run_path(sys.argv[1])
state = {
    "research_summary": "研究问题",
    "paper_analysis": [{"id": "P1", "key": "K1", "title": "Paper", "doi": "", "error": "分析 Agent 调用失败"}],
    "paper_issues": [],
    "existing_contributions": {},
    "innovations": [],
}
try:
    tool["report"](state)
except ValueError as error:
    assert "全部论文均未生成可核对的原文证据" in str(error)
    print("report failure ok")
else:
    raise AssertionError("a report was produced without verified evidence")
`, script]);
});

test("the literature report retains all 30 papers and every field across Feishu replies", { skip: !existsSync(pdfPython) }, async () => {
  const { stdout } = await exec(pdfPython, ["-B", "-c", `
import json, runpy, sys
report = runpy.run_path(sys.argv[1])["literature_report"]
papers = []
for n in range(1, 31):
    key = f"P{n}"
    claim = {"claim": "证据内容" * 80, "page": 2}
    papers.append({"id": key, "key": key, "title": f"论文 {n:02d}", "doi": f"10.1234/paper{n}",
                   "research_method": [claim], "experimental_method": [claim], "solved": [claim],
                   "unsolved": [{**claim, "id": f"{key}.unsolved.1", "kind": "作者局限"}]})
papers[4] = {**papers[4], "error": "文件没有文字层", "research_method": [], "experimental_method": [],
             "solved": [], "unsolved": []}
state = {"paper_analysis": papers, "existing_contributions": {"project_comparisons": [{
    "evidence_id": "P30.unsolved.1", "source": {"path": "project.md", "line": 1}, "relation": "对应机制"}]},
    "innovations": []}
print(json.dumps(report(state)))
`, script], { maxBuffer: 1_000_000 });
  const { output } = JSON.parse(stdout);
  const replies = markdownResultPosts(output, 112).map(message => message.post.zh_cn.content[0][0].text);
  assert(replies.length > 1);
  const delivered = replies.join("\n\n");
  assert(delivered.indexOf("P30 · 论文 30") < delivered.indexOf("P1 · 论文 01"));
  assert.match(delivered, /\| 论文 \| 发表日期 \| 原文核对 \| 解决了什么问题 \| 研究方法 \| 实验方法 \| 未解决的问题 \| 纳入依据 \|/);
  assert.equal((delivered.match(/\[P\d+ · 论文 \d+\]/g) || []).length, 30);
  assert.equal(delivered.split("文件没有文字层").length - 1, 1);
  assert.equal((delivered.match(/PDF 第 2 页/g) || []).length, 116);
  assert.match(delivered, /## 我的创新点[\s\S]*## 待实现研究方向/);
});

test("the approved literature plan searches every listed query and never generates an unapproved replacement", { skip: !existsSync(python) }, async () => {
  const download = path.join(root, "scripts/paper-download/workflow.py");
  await exec(python, ["-B", "-c", `
import runpy, sys
recipe = runpy.run_path(sys.argv[1])
search = recipe["search"]
used = []
terms = ["embedded lab", "board lease", "host device sessions", "driver debugging", "firmware restore"]
def fetch(query, limit, deadline, window, attempts):
    used.append(query)
    if query == terms[1]:
        raise recipe["QueryRejected"]("test rejection")
    return []
def rewrite(*args):
    raise AssertionError("a rejected approved query must never be replaced automatically")
search.__globals__["search_sources"] = fetch
state = {"reviewed_search":{"queries":[{"query": term} for term in terms]},
         "queries":'["outside scope"]', "publication_range":{"start":"2023-11-22", "end":"2026-11-22"}}
result = search(state, [], rewrite)
assert used == terms
assert result["failed_queries"] == [terms[1]]
`, download]);
});

test("Chinese literature search exposes authorization status and merges CNKI and Wanfang results", { skip: !existsSync(python) }, async () => {
  const download = path.join(root, "scripts/paper-download/workflow.py");
  await exec(python, ["-B", "-c", `
import json, os, runpy, sys, time

recipe = runpy.run_path(sys.argv[1])
search = recipe["search_sources"]
scope = search.__globals__
for provider in ("openalex_papers", "crossref_papers", "doaj_papers", "semantic_scholar_papers", "aminer_papers"):
    scope[provider] = lambda *args, **kwargs: []
for name in ("CNKI_MCP_KEY", "CNKI_SERVICE_CODE", "CNKI_MCP_SEARCH_TOOL", "WFDATA_APP_KEY", "WFDATA_APP_CODE"):
    os.environ.pop(name, None)

attempts = []
assert search("远程实验", 10, time.monotonic() + 10, None, attempts) == []
assert {row["source"] for row in attempts if row["status"] == "skipped"} >= {"知网", "万方"}

os.environ.update({"CNKI_MCP_KEY": "fixture-key", "CNKI_SERVICE_CODE": "academic-fixture",
                   "WFDATA_APP_KEY": "fixture-app", "WFDATA_APP_CODE": "fixture-code"})
methods = []
def request(url, payload, deadline, headers, read):
    assert deadline > time.monotonic()
    if url == "https://api.wanfangdata.com.cn/openwanfang/getQuery":
        assert headers == {"X-Ca-AppKey": "fixture-app", "Authorization": "APPCODE fixture-code"}
        assert payload["query"] == "远程实验" and "OpenThesis" in payload["collections"]
        return {"documents": [{"resourceType": "Periodical", "fields": {
            "Id": "wf-123", "Title": ["远程实验研究"], "Creator": ["张三"], "DOI": "10.1234/example",
            "PublishDate": "2025-08-01", "Abstract": "万方题录",
        }}]}, {}
    assert url == "https://mcp.cnki.net/mcp/academic-fixture" and headers["X-MCP-Key"] == "fixture-key"
    method = payload["method"]
    methods.append(method)
    if method == "initialize":
        result = {"protocolVersion": "2025-06-18"}
        return {"id": 1, "result": result}, {"Mcp-Session-Id": "fixture"}
    assert headers["Mcp-Session-Id"] == "fixture"
    if method == "notifications/initialized":
        return None, {}
    if method == "tools/list":
        result = {"tools": [{"name": "search_papers", "inputSchema": {
            "properties": {"query": {"type": "string"}, "limit": {"type": "integer", "maximum": 5}},
            "required": ["query"],
        }}]}
        return {"id": 2, "result": result}, {}
    assert payload["params"] == {"name": "search_papers", "arguments": {"query": "远程实验", "limit": 5}}
    result = {"structuredContent": {"results": [{
        "title": "远程实验研究", "id": "cnki-123", "doi": "10.1234/example", "year": 2025,
        "url": "https://kns.cnki.net/kcms2/article/abstract?v=fixture",
    }, {"title": "远程实验的另一种方法", "id": "cnki-456", "year": 2025}]}}
    return {"id": 3, "result": result}, {}

scope["provider_request"] = request
attempts = []
papers = search("远程实验", 10, time.monotonic() + 10, {"start": "2025-01-01", "end": "2026-01-01"}, attempts)
assert len(papers) == 2
assert [p["doi"] for p in papers].count("10.1234/example") == 1
assert {row["source"]: row["count"] for row in attempts if row["status"] == "ok"} == {"知网": 2, "万方": 1}
assert methods == ["initialize", "notifications/initialized", "tools/list", "tools/call"]
`, download]);
});

test("paper downloads use the Windows loopback proxy only on eligible Fake-IP hops", { skip: !existsSync(python) }, async () => {
  const download = path.join(root, "scripts/paper-download/workflow.py");
  await exec(python, ["-B", "-c", String.raw`
import runpy, sys
from pathlib import Path
from types import SimpleNamespace
from unittest import TestCase
from unittest.mock import patch

recipe = runpy.run_path(sys.argv[1])
check = recipe["check_pdf_url"]
download = recipe["download_pdf"]
globals_ = check.__globals__
env = {"SystemRoot": "C:/Windows"}
globals_["os"] = SimpleNamespace(name="nt", environ=env)
hosts = {"fake.example": ["198.19.22.1"], "public.example": ["1.1.1.1"],
         "mixed.example": ["198.18.1.1", "10.0.0.8"]}
globals_["getaddrinfo"] = lambda host, port: [(2, 1, 6, "", (ip, port)) for ip in hosts[host]]
fake = "https://fake.example/paper.pdf"
public = "https://public.example/paper.pdf"
mixed = "https://mixed.example/paper.pdf"
proxy = "http://127.0.0.1:7892"
case = TestCase()
with patch("urllib.request.getproxies_registry", return_value={"https": proxy}, create=True) as registry, \
     patch("urllib.request.proxy_bypass_registry", return_value=False, create=True) as bypass:
    assert check(public) == ""
    registry.assert_not_called()
    assert check(fake) == proxy
    with case.assertRaisesRegex(ValueError, "公开 HTTPS"):
        check(mixed)
    bypass.return_value = True
    with case.assertRaisesRegex(ValueError, "Fake-IP"):
        check(fake)
    bypass.return_value = False
    env["no_proxy"] = ".example"
    with case.assertRaisesRegex(ValueError, "Fake-IP"):
        check(fake)
    del env["no_proxy"]
    env["ALL_PROXY"] = "http://localhost:8888"
    assert check(fake) == env["ALL_PROXY"]
    env["HTTPS_PROXY"] = "http://[::1]:8989"
    assert check(fake) == env["HTTPS_PROXY"]
    for invalid in ("http://10.0.0.2:8080", "http://localhost:bad", "http://user@127.0.0.1:80"):
        env["HTTPS_PROXY"] = invalid
        with case.assertRaisesRegex(ValueError, "Fake-IP"):
            check(fake)
    del env["ALL_PROXY"], env["HTTPS_PROXY"]
    for invalid in ({}, {"https": "https://proxy.example:443"}):
        registry.return_value = invalid
        with case.assertRaisesRegex(ValueError, "Fake-IP"):
            check(fake)
    registry.return_value = {"https": proxy}
    globals_["os"].name = "posix"
    with case.assertRaisesRegex(ValueError, "Fake-IP"):
        check(fake)
    globals_["os"].name = "nt"
    initial = env.copy()
    pdf = b"%PDF-1.7\nbody\n%%EOF\n"
    for source, target in ((fake, public), (public, fake), (fake, mixed)):
        def transfer(args, **kw):
            url = args[-1]
            assert "--location" not in args
            assert ("--proxy" in args) == (url == fake)
            if url == fake:
                assert args[args.index("--proxy") + 1] == proxy
            if url == source:
                return SimpleNamespace(stdout="302\n" + target + "\ntext/html")
            assert url == target
            Path(args[args.index("--output") + 1]).write_bytes(pdf)
            return SimpleNamespace(stdout="200\n\napplication/pdf")
        with patch("subprocess.run", side_effect=transfer) as curl:
            if target == mixed:
                with case.assertRaisesRegex(ValueError, "公开 HTTPS"):
                    download(source)
                assert curl.call_count == 1
            else:
                assert download(source) == pdf
                assert curl.call_count == 2
            assert env == initial
`, download]);
});

test("paper downloads accept proxied Fake-IP DNS and derive public MDPI CDN PDFs", { skip: !existsSync(python) }, async () => {
  const download = path.join(root, "scripts/paper-download/workflow.py");
  await exec(python, ["-B", "-c", `
import os, runpy, sys, time
from unittest.mock import patch

for name in ("https_proxy", "all_proxy", "no_proxy"):
    os.environ.pop(name, None)

recipe = runpy.run_path(sys.argv[1])
check = recipe["check_pdf_url"]
variants = recipe["pdf_url_variants"]
content_error = recipe["pdf_content_error"]
download_open = recipe["download_open_pdf"]
getaddrinfo = check.__globals__["getaddrinfo"]

def addresses(ip):
    return [(2, 1, 6, "", (ip, 443))]

check.__globals__["getaddrinfo"] = lambda host, port: addresses("198.18.0.99")
os.environ["NO_PROXY"] = ""
os.environ["HTTPS_PROXY"] = "http://127.0.0.1:7892"
check("https://www.mdpi.com/2078-2489/15/4/209/pdf")

check.__globals__["getaddrinfo"] = lambda host, port: addresses("10.0.0.7")
try:
    check("https://www.mdpi.com/2078-2489/15/4/209/pdf")
    raise AssertionError("private DNS address accepted")
except ValueError as error:
    assert "公开 HTTPS" in str(error)

check.__globals__["getaddrinfo"] = lambda host, port: addresses("198.18.0.99")
for name in ("HTTPS_PROXY", "ALL_PROXY"):
    os.environ.pop(name, None)
try:
    with patch("urllib.request.getproxies_registry", return_value={}, create=True), patch("urllib.request.proxy_bypass_registry", return_value=False, create=True):
        check("https://www.mdpi.com/2078-2489/15/4/209/pdf")
    raise AssertionError("Fake-IP accepted without a loopback proxy")
except ValueError as error:
    assert "Fake-IP" in str(error)

os.environ["HTTPS_PROXY"] = "http://127.0.0.1:7892"
os.environ["NO_PROXY"] = ".mdpi.com"
try:
    check("https://www.mdpi.com/2078-2489/15/4/209/pdf")
    raise AssertionError("excluded host accepted through proxy")
except ValueError as error:
    assert "Fake-IP" in str(error)

assert variants("https://www.mdpi.com/2078-2489/15/4/209/pdf")[0] == (
    "https://mdpi-res.com/d_attachment/information/"
    "information-15-00209/article_deploy/information-15-00209.pdf")
assert variants("https://www.mdpi.com/2076-3417/14/22/10115/pdf")[0] == (
    "https://mdpi-res.com/d_attachment/applsci/"
    "applsci-14-10115/article_deploy/applsci-14-10115.pdf")
assert "浏览器校验页" in content_error(b"<!DOCTYPE html><html>challenge</html>", "text/html")
assert "接口数据" in content_error(b'{"status":"blocked"}', "application/json")
assert content_error(b"%PDF-1.7\\nbody\\n%%EOF\\n", "application/pdf") == ""

download_open.__globals__["check_pdf_url"] = lambda url: None
download_open.__globals__["public_pdf_locations"] = lambda identifier, deadline: []
download_open.__globals__["download_pdf"] = lambda url, deadline: b"%PDF-1.7\\nbody\\n%%EOF\\n"
paper = {"id": "W123", "doi": "", "pdf_url": "https://www.mdpi.com/2078-2489/15/4/209/pdf"}
pdf, origin = download_open(paper, time.monotonic() + 30, lambda content: None)
assert pdf.startswith(b"%PDF-")
assert origin == (
    "https://mdpi-res.com/d_attachment/information/"
    "information-15-00209/article_deploy/information-15-00209.pdf")

check.__globals__["getaddrinfo"] = getaddrinfo
print("proxy PDF validation ok")
`, download]);
});

test("a failed publisher download falls back to a verified published PMC PDF for the same DOI", { skip: !existsSync(python) }, async () => {
  const download = path.join(root, "scripts/paper-download/workflow.py");
  await exec(python, ["-B", "-c", `
import hashlib, io, json, runpy, sys, time

recipe = runpy.run_path(sys.argv[1])
download = recipe["download_open_pdf"]
doi, pmcid = "10.1234/paper", "PMC1234567"
direct = "https://example.org/publisher.pdf"
prefix = recipe["PMC_ARCHIVE"] + pmcid + ".1/"
archived = prefix + pmcid + ".1.pdf"
pdf = b"%PDF-1.5 test %%EOF"
checksum = hashlib.md5(pdf, usedforsecurity=False).hexdigest()
paper = {"id": "W123", "doi": doi, "pdf_url": direct}
metadata_calls, pdf_calls = [], []
mode = "fallback"

def json_response(url, timeout):
    assert 0 < timeout <= 6
    metadata_calls.append(url)
    if getattr(url, "full_url", "").startswith("https://api.openalex.org/"):
        data = {"best_oa_location": {"is_oa": True, "pdf_url": direct},
                "locations": [{"is_oa": True, "pdf_url": None, "landing_page_url": "https://pmc.ncbi.nlm.nih.gov/articles/" + pmcid}]}
    elif url.startswith(recipe["PMC_CONVERTER"]):
        assert "ids=10.1234%2Fpaper" in url
        data = {"records": [{"pmcid": pmcid, "doi": doi, "versions": [
            {"pmcid": pmcid + ".1"}, {"pmcid": pmcid + ".2", "current": True}]}]}
    elif url == recipe["PMC_ARCHIVE"] + f"{pmcid}.2/{pmcid}.2.json":
        data = {"pmcid": pmcid, "doi": doi, "is_manuscript": True}
    else:
        assert url == prefix + pmcid + ".1.json"
        data = {"pmcid": pmcid, "doi": "10.1234/other" if mode == "wrong DOI" else doi,
                "is_manuscript": False,
                "pdf_url": f"s3://pmc-oa-opendata/{pmcid}.1/{pmcid}.1.pdf?md5={checksum}"}
    return io.BytesIO(json.dumps(data).encode())

def get_pdf(url, deadline):
    assert time.monotonic() < deadline
    pdf_calls.append(url)
    if url == direct and mode != "direct":
        raise ValueError("PDF 来源返回 HTTP 403。")
    return b"bad checksum" if mode == "damaged" else pdf

def inspect(content):
    assert content == pdf

def acquire():
    return download(paper, time.monotonic() + 40, inspect)

download.__globals__.update(
    urlopen=json_response,
    download_pdf=get_pdf,
    unpaywall_locations=lambda *args: [],
    semantic_open_locations=lambda *args: [],
    arxiv_locations=lambda *args: [],
    europepmc_locations=lambda *args: [],
)
assert acquire() == (pdf, archived)
assert pdf_calls == [direct, archived]
assert len(metadata_calls) == 4

mode = "wrong DOI"
try:
    acquire()
    raise AssertionError("mismatched DOI accepted")
except ValueError as error:
    assert "403" in str(error) and "PMC" in str(error)
assert pdf_calls[-1] == direct

mode = "damaged"
try:
    acquire()
    raise AssertionError("bad checksum accepted")
except ValueError as error:
    assert "403" in str(error) and "校验值不一致" in str(error)

mode = "direct"
metadata_calls.clear()
assert acquire() == (pdf, direct)
assert metadata_calls == []
`, download]);
});

test("model fallback saves a verified open PDF and rejects a mismatched file", { skip: !existsSync(python) }, async t => {
  if (!await hasPdfModule(t)) return;
  const folder = await temp(t);
  const download = path.join(root, "scripts/paper-research/export.py");
  await exec(pdfPython, ["-B", "-c", `
import json, re, runpy, sys, time
from pathlib import Path
from pypdf import PdfWriter
from pypdf.generic import NameObject, DictionaryObject, DecodedStreamObject

root = Path(sys.argv[1])
exporter = runpy.run_path(sys.argv[2])
download_to_workspace = exporter["download_to_workspace"]

def make_pdf(path, statement):
    writer = PdfWriter()
    page = writer.add_blank_page(300, 300)
    font = DictionaryObject({NameObject("/Type"): NameObject("/Font"),
                             NameObject("/Subtype"): NameObject("/Type1"),
                             NameObject("/BaseFont"): NameObject("/Helvetica")})
    page[NameObject("/Resources")] = DictionaryObject({NameObject("/Font"): DictionaryObject({NameObject("/F1"): font})})
    stream = DecodedStreamObject()
    stream.set_data(("BT /F1 11 Tf 20 240 Td (" + statement + ") Tj ET").encode())
    page[NameObject("/Contents")] = writer._add_object(stream)
    writer.write(path)

make_pdf(root / "match.pdf", "Verified fallback paper 10.1234/verified")
make_pdf(root / "mismatch.pdf", "Completely different subject")
paper = {"id": "P1234567890abcdef12345678", "title": "Verified fallback paper",
         "doi": "10.1234/verified", "date": "2025-05-01", "authors": ["A"],
         "abstract": "", "pdf_url": ""}

def run(pdf_name):
    workspace = root / ("project-" + pdf_name)
    run_directory = root / "desk" / "runs" / ("run-" + pdf_name)
    workspace.mkdir()
    run_directory.mkdir(parents=True)
    state = {"input": "test", "candidates": [paper], "selected_papers": json.dumps([paper["id"]]),
             "failed_queries": [], "search_attempts": [], "search_note": "", "reuse_papers": [],
             "reviewed_search": None, "research_matches": {},
             "publication_range": {"start": "2023-01-01", "end": "2026-11-23"}, "max_papers": 1}
    tool = {
        "selected_papers": lambda state, limit=None: [paper],
        "download_setting": lambda state, name, default, label: 1,
        "workspace_publication_range": lambda state: {"start": "2023-01-01", "end": "2026-11-23"},
        "normalized_doi": lambda value: (value or "").lower(),
        "paper_identity": lambda value: re.sub(r"\\W+", "", (value or "").casefold()),
        "valid_paper_id": lambda value: True,
        "in_publication_range": lambda value, window: True,
        "source_url": lambda row: "https://doi.org/" + row["doi"],
        "download_open_pdf": lambda row, deadline, inspect: (_ for _ in ()).throw(ValueError("缺少开放 PDF")),
        "download_pdf": lambda url, deadline: (root / pdf_name).read_bytes(),
        "search_summary": lambda attempts: [],
    }
    class Context:
        request = {"cwd": str(workspace), "runDirectory": str(run_directory), "session": "fallback-fixture"}
        def agent(self, agent_id, prompt, field, state, inputs, **kwargs):
            assert field == "download_recovery" and kwargs["timeout"] >= 1
            return {"download_recovery": json.dumps([{
                "paper_id": paper["id"], "found": True,
                "pdf_url": "https://example.org/" + pdf_name,
            }])}
    return download_to_workspace(state, Context(), str(root / "neutral"), tool,
                                 sys.argv[3], [], {"agentId": "codex"},
                                 "", "fallback prompt", "codex")

matched = run("match.pdf")
assert len(matched["downloaded_refs"]) == 1
metadata = json.loads((Path(matched["downloaded_refs"][0]).parent / "文献信息.json").read_text(encoding="utf-8"))
assert metadata["recovery"] == "model"
assert "模型兜底新增 1 篇原文" in matched["output"]

mismatched = run("mismatch.pdf")
assert mismatched["downloaded_refs"] == []
assert "未通过 PDF 或题名校验" in mismatched["output"]
print("fallback ok")
`, folder, download, pdfPython]);

  const workflow = paperResearchWorkflow(
    { id: "processing", name: "论文处理", publishedAt: "2026-01-01" },
    { id: "analysis", name: "论文提取", cwd: "", publishedAt: "2026-01-01" },
    path.join(folder, "neutral"),
  );
  const emptyCode = workflow.nodes.find(node => node.id === "no_papers").code;
  assert.match(emptyCode, /未取得任何论文原文/);
  const check = path.join(folder, "check-empty.py");
  const indented = emptyCode.split("\n").map(line => "    " + line).join("\n");
  await writeFile(check, `def check(state):\n${indented}\n\ncheck({"processing_summary": "目标 30 篇，已保存 0 篇有效原文。", "downloaded_refs": []})\n`);
  const { stdout } = await exec(pdfPython, ["-B", "-c", `
import runpy, sys
try:
    runpy.run_path(sys.argv[1])
except ValueError as error:
    assert "未取得任何论文原文" in str(error)
    print("empty ok")
else:
    raise AssertionError("zero papers did not fail")
`, check]);
  assert.match(stdout, /empty ok/);
});

test("paper downloads reserve separate time for model fallback after direct sources", { skip: !existsSync(python) }, async t => {
  const folder = await temp(t);
  const exportScript = path.join(root, "scripts/paper-research/export.py");
  await exec(python, ["-B", "-c", `
import runpy, sys
from pathlib import Path

recipe = runpy.run_path(sys.argv[1])
download = recipe["download_to_workspace"]

class Clock:
    now = 1000.0
    def monotonic(self):
        return self.now

clock = Clock()
download.__globals__["time"] = clock
root = Path(sys.argv[2])
paper = {"id": "W123456789", "title": "Fallback timing paper", "doi": "10.1234/timing",
         "date": "2025-01-01", "authors": ["A"], "abstract": "", "pdf_url": ""}
state = {"input": "test", "candidates": [paper], "selected_papers": '["W123456789"]',
         "failed_queries": [], "search_attempts": [], "search_note": "", "reuse_papers": [],
         "reviewed_search": {"approved": True}, "research_matches": {},
         "publication_range": {"start": "2023-01-01", "end": "2026-12-31"}, "max_papers": 1}
direct_deadlines, agent_calls = [], []

def direct(item, deadline, inspect):
    direct_deadlines.append(deadline)
    clock.now += 430
    raise ValueError("no direct PDF")

tool = {
    "selected_papers": lambda value, limit=None: [paper],
    "download_setting": lambda value, name, default, label: 1,
    "workspace_publication_range": lambda value: {"start": "2023-01-01", "end": "2026-12-31"},
    "normalized_doi": lambda value: (value or "").lower(),
    "paper_identity": lambda value: "".join(ch for ch in (value or "").casefold() if ch.isalnum()),
    "valid_paper_id": lambda value: True,
    "in_publication_range": lambda value, window: True,
    "source_url": lambda row: "https://doi.org/" + row["doi"],
    "download_open_pdf": direct,
    "download_pdf": lambda url, deadline: (_ for _ in ()).throw(AssertionError("unexpected recovery download")),
    "pdf_url_variants": lambda value: [value],
    "search_summary": lambda attempts: [],
}

class Context:
    request = {"cwd": str(root / "workspace"), "runDirectory": str(root / "run"), "session": "timing"}
    def agent(self, agent_id, prompt, field, value, inputs, **kwargs):
        agent_calls.append((field, kwargs["timeout"]))
        return {"download_recovery": "[]"}

for path in (Path(Context.request["cwd"]), Path(Context.request["runDirectory"])):
    path.mkdir(parents=True, exist_ok=True)

download(state, Context(), str(root / "neutral"), tool, sys.executable, [], {"agentId": "codex"},
         "", "fallback prompt", "codex")

assert direct_deadlines == [1420.0]
assert agent_calls == [("download_recovery", 5)]
print("fallback budget ok")
`, exportScript, folder]);
});
