import path from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { DeskService } from "../../backend/service.mjs";
import { createWorkflow } from "../../shared/workflows.mjs";
import { isWorkflowEnabled } from "../../shared/workflow-status.mjs";
import { resolveWorkflowModules } from "../../shared/workflow-modules.mjs";
import { contributionField, paperAnalysisId, upgradePublishedAnalysis } from "../paper-analysis/install.mjs";
import { installPaperTool, installZoteroTool, upgradePublishedPaperDownload } from "../paper-download/install.mjs";
import { relocatePaperTools } from "./relocate-tools.mjs";
import { upgradeWorkspacePaperResearch } from "./workspace.mjs";

const workflowId = "01340839-295d-4e72-a0a9-04e49cb2caaf";
const name = "文献研究";

export function paperResearchWorkflow(processing, analysis, defaultWorkspace) {
  const flow = createWorkflow("", "code");
  Object.assign(flow, {
    id: workflowId, name, cwd: analysis.cwd || defaultWorkspace, recursionLimit: 500,
    description: "按项目工作区或研究方向检索、下载并分批翻译文献，再结合本轮论文原文提取项目研究问题、逐篇分析和候选创新点。",
    positions: { start: { x: 24, y: 64 }, end: { x: 1144, y: 64 } },
  });
  flow.fields[0].description = "研究方向或项目简介，选好项目工作区后可留空";
  flow.fields.push(
    { name: "project", type: "string", default: "", reducer: "replace", input: true, description: "Zotero 项目名（可选）" },
    { name: "processing_summary", type: "string", default: "", reducer: "replace", description: "本轮检索、下载和翻译结果" },
    { name: "downloaded_refs", type: "list", default: [], reducer: "replace", description: "本轮下载的 Zotero 原文附件链接" },
    { name: "zotero_refs", type: "string", default: "", reducer: "replace", description: "提取模块的补充引用，默认留空" },
    { name: "research_summary", type: "string", default: "", reducer: "replace", description: "本项目研究问题摘要" },
    { name: "paper_analysis", type: "list", default: [], reducer: "replace", description: "逐篇研究方法、实验方法、已解决和未解决的问题" },
    { name: "innovations", type: "list", default: [], reducer: "replace", description: "结合项目与论文证据的候选创新点" },
  );
  flow.nodes = [
    { id: "prepare", name: "准备研究输入", type: "python", x: 164, y: 48, code: [
      'if state["input"].strip():',
      '    return {}',
      'from pathlib import Path',
      `if Path(context.request["cwd"]).resolve() == Path(${JSON.stringify(defaultWorkspace)}).resolve():`,
      '    raise ValueError("请选择项目工作区或填写研究方向。")',
      'return {"input": "请阅读当前项目工作区的项目说明、研究目标与实验记录，依据项目资料确定研究方向，用公开的学术术语开展文献研究。"}',
    ].join("\n") },
    { id: "process_papers", name: processing.name, type: "module", moduleId: processing.id, moduleVersion: processing.publishedAt,
      x: 404, y: 48, inputs: { input: "input", project: "project" },
      outputs: { output: "processing_summary", downloaded_refs: "downloaded_refs" } },
    { id: "check_papers", name: "有可分析的论文？", type: "condition", x: 644, y: 48 },
    { id: "extract", name: analysis.name, type: "module", moduleId: analysis.id, moduleVersion: analysis.publishedAt,
      x: 904, y: 48, inputs: { input: "input", zotero_refs: "zotero_refs", downloaded_refs: "downloaded_refs" },
      outputs: { output: "output", research_summary: "research_summary", paper_analysis: "paper_analysis", innovations: "innovations" } },
    { id: "no_papers", name: "返回检索和下载结果", type: "python", x: 644, y: 216,
      code: [
        'summary = state["processing_summary"] or "本轮没有可分析的论文。"',
        'if not state.get("downloaded_refs"):',
        '    raise ValueError("文献下载失败，未取得任何论文原文。\\n" + summary)',
        'return {"output": summary}',
      ].join("\n") },
  ];
  flow.edges = [
    ["__start__", "prepare"], ["prepare", "process_papers"], ["process_papers", "check_papers"],
    ["check_papers", "extract", { label: "有论文", condition: { field: "downloaded_refs", op: "truthy" } }],
    ["check_papers", "no_papers", { label: "无论文" }], ["extract", "__end__"], ["no_papers", "__end__"],
  ].map(([source, target, options]) => ({ id: source + "-" + target, source, target, autoRoute: true, ...options }));
  const exported = withReportExport(flow, defaultWorkspace);
  return analysis.modulePorts?.outputs?.includes("existing_contributions") ? withContributionOutput(exported, analysis.id) : exported;
}

function withContributionOutput(workflow, analysisId) {
  if (workflow.nodes.find(n => n.id === "extract")?.outputs.existing_contributions) return workflow;
  const flow = structuredClone(workflow);
  const extract = flow.nodes.find(n => n.id === "extract" && n.moduleId === analysisId);
  const gate = flow.nodes.find(n => n.id === "check_papers");
  const empty = flow.nodes.find(n => n.id === "no_papers");
  if (!extract || !gate || !empty) throw new Error("文献研究流程的提取或分支节点已自定义，请核对后更新。");
  const edges = [
    ["process_papers", gate.id, "process_papers", extract.id],
    [gate.id, extract.id, gate.id, "export_report"],
    [extract.id, "export_report", extract.id, gate.id],
  ];
  for (const [from, to, source, target] of edges) {
    const index = workflow.edges.findIndex(e => e.source === from && e.target === to);
    if (index < 0) throw new Error("无法升级文献研究的自定义连线。");
    const edge = workflow.edges[index];
    flow.edges[index] = { id: source + "-" + target, source, target, autoRoute: true,
      ...(edge.condition && { condition: edge.condition, label: edge.label }) };
  }
  [extract.x, gate.x] = [gate.x, extract.x];
  [extract.y, gate.y] = [gate.y, extract.y];
  empty.x = gate.x;
  empty.name = "附上检索和下载结果";
  empty.code = [
    'summary = "\\n\\n".join(filter(None, [state["output"], state["processing_summary"]]))',
    'if not state.get("downloaded_refs"):',
    '    raise ValueError("文献下载失败，未取得任何论文原文。\\n" + summary)',
    'return {"output": summary}',
  ].join("\n");
  flow.fields.push(contributionField());
  extract.outputs.existing_contributions = "existing_contributions";
  return flow;
}

function withReportExport(workflow, defaultWorkspace) {
  if (workflow.nodes.some(n => n.id === "export_report")) return workflow;
  const flow = structuredClone(workflow);
  const end = flow.positions?.end || { x: Math.max(...flow.nodes.map(n => n.x ?? 0)) + 250, y: 64 };
  flow.fields.push({ name: "report_path", type: "string", default: "", reducer: "replace", description: "本轮 Markdown 报告的完整路径" });
  flow.nodes.push({ id: "export_report", name: "保存研究报告", type: "python", x: end.x, y: end.y - 16, code: [
    "from pathlib import Path",
    "from tempfile import NamedTemporaryFile",
    'root = Path(context.request["cwd"]).resolve()',
    `if root == Path(${JSON.stringify(defaultWorkspace)}).resolve():`,
    '    root = Path(context.request["runDirectory"]).resolve().parents[2]',
    'folder = root / "文献研究" / context.request["session"]',
    'folder.mkdir(parents=True, exist_ok=True)',
    'report = folder / "研究报告.md"',
    'with NamedTemporaryFile(dir=folder, delete=False) as temp:',
    '    temporary = Path(temp.name)',
    'try:',
    '    text = state["output"]',
    '    temporary.write_bytes((text if text.endswith("\\n") else text + "\\n").encode("utf-8"))',
    '    temporary.replace(report)',
    'finally:',
    '    temporary.unlink(missing_ok=True)',
    'return {"report_path": str(report)}',
  ].join("\n") });
  for (const edge of flow.edges) if (edge.target === "__end__") edge.target = "export_report";
  flow.edges.push({ id: "export_report-end", source: "export_report", target: "__end__", autoRoute: true });
  flow.positions = { ...flow.positions, end: { x: end.x + 244, y: end.y } };
  return flow;
}

async function installPaperExportTools(desk) {
  const [exporter, download, translation] = await Promise.all([
    installPaperTool(desk, new URL("./export.py", import.meta.url), "paper_research_export", "py"),
    installZoteroTool(desk),
    installPaperTool(desk, new URL("../paper-translate/workflow.py", import.meta.url), "paper_translate", "py"),
  ]);
  return { exporter, download, translation };
}

function withPaperFiles(workflow, workspace, { exporter, download, translation }) {
  if (workflow.nodes.some(n => n.id === "export_papers")) return workflow;
  const flow = structuredClone(workflow);
  const next = flow.edges.find(e => e.source === "process_papers" && ["extract", "check_papers"].includes(e.target));
  const target = flow.nodes.find(n => n.id === next?.target);
  const report = flow.nodes.find(n => n.id === "export_report");
  if (!target || !report) throw new Error("文献研究的论文处理或报告节点已自定义，请核对后更新。");
  const script = `from runpy import run_path\nrecipe = run_path(${JSON.stringify(exporter)})`;
  const args = [workspace, download, translation].map(value => JSON.stringify(value)).join(", ");
  const pdf = { id: "export_papers", name: "保存论文到工作区", type: "python", x: target.x, y: target.y,
    code: `${script}\nreturn recipe["export_papers"](state, context, ${args})` };
  for (const position of [...flow.nodes, ...Object.values(flow.positions || {})])
    if (position.x >= pdf.x) position.x += 244;
  flow.nodes.splice(flow.nodes.indexOf(target), 0, pdf);
  flow.edges[flow.edges.indexOf(next)] = { id: "process_papers-export_papers", source: "process_papers", target: pdf.id, autoRoute: true };
  flow.edges.push({ id: pdf.id + "-" + target.id, source: pdf.id, target: target.id, autoRoute: true });
  flow.fields.push(
    { name: "paper_files", type: "list", default: [], reducer: "replace", description: "已保存到工作区的论文 PDF 清单" },
    { name: "paper_file_issues", type: "list", default: [], reducer: "replace", description: "论文附件导出情况" },
  );
  report.code = `${script}\nreturn recipe["export_report"](state, context, ${JSON.stringify(workspace)})`;
  return flow;
}

function matchesPublished(entry) {
  const { publishedAt, ...active } = entry.published || {};
  // Compare against the parent's own pins, including when a new child output still needs mapping.
  const pins = Object.values(active.modules || {}).map(published => ({ id: published.id, published }));
  return Boolean(publishedAt && isWorkflowEnabled(entry) && isDeepStrictEqual(resolveWorkflowModules(entry.draft, pins), active));
}

async function updatePublished(desk, settings, entry, workflow) {
  if (workflow === entry.draft) return settings;
  if (!matchesPublished(entry))
    throw new Error(`「${entry.draft.name}」含未发布的修改或已停用，无法直接更新正式版本。`);
  return desk.saveWorkflow({ revision: settings.revision, workflow, publish: true });
}

// Only upgrade an existing published template during a desktop update.
export async function upgradeInstalledPaperResearch(desk) {
  let settings = await upgradePublishedPaperDownload(desk, await desk.platform.read());
  const analysis = settings.workflows.find(w => w.id === paperAnalysisId);
  const parent = settings.workflows.find(w => w.id === workflowId);
  if (!analysis?.draft.nodes.some(n => n.id === "synthesize")) return;
  if (![analysis, parent].filter(Boolean).every(matchesPublished)) return;
  const workspace = path.join(desk.home, "desk", "paper-analysis-workspace");
  let workflow = parent && withContributionOutput(withReportExport(parent.draft, workspace), analysis.id);
  if (workflow && !workflow.nodes.some(n => n.id === "export_papers"))
    workflow = withPaperFiles(workflow, workspace, await installPaperExportTools(desk));
  settings = await upgradePublishedAnalysis(desk, settings);
  if (parent && workflow !== parent.draft)
    settings = await desk.saveWorkflow({ revision: settings.revision, workflow, publish: true });
  await upgradeWorkspacePaperResearch(desk, settings, workflowId);
}

export async function installPaperResearch(desk, { pdfTools } = {}) {
  let settings = await desk.platform.read();
  const priorAnalysis = settings.workflows.find(w => w.id === paperAnalysisId);
  if (priorAnalysis?.draft.nodes.some(n => n.id === "synthesize"))
    settings = await upgradePublishedAnalysis(desk, settings);
  let entry = settings.workflows.find(item => item.id === workflowId);
  const existing = Boolean(entry);
  const processingId = entry?.published?.nodes.find(n => n.id === "process_papers")?.moduleId
    || settings.workflows.find(item => item.published?.name === "论文处理")?.id;
  let processing = settings.workflows.find(item => item.id === processingId);
  const workspace = path.join(desk.home, "desk", "paper-analysis-workspace");
  for (const id of new Set(processing?.published?.nodes.filter(n => n.type === "module").map(n => n.moduleId))) {
    const child = settings.workflows.find(item => item.id === id);
    const repaired = await relocatePaperTools(child.draft, path.join(desk.home, "desk", "workflow-tools"));
    settings = await updatePublished(desk, settings, child, repaired);
  }
  processing = settings.workflows.find(item => item.id === processingId);
  entry = settings.workflows.find(item => item.id === workflowId);
  if (!entry) {
    const analysis = settings.workflows.find(item => item.id === paperAnalysisId);
    if (!isWorkflowEnabled(processing) || !isWorkflowEnabled(analysis))
      throw new Error("请先发布并启用论文处理与论文提取工作流。");
    const draft = paperResearchWorkflow(processing.published, analysis.published, workspace);
    const workflow = withPaperFiles(draft, workspace, pdfTools || await installPaperExportTools(desk));
    settings = await desk.saveWorkflow({ workflow, revision: settings.revision, publish: true });
    entry = settings.workflows.find(item => item.id === workflowId);
  } else {
    const analysis = settings.workflows.find(w => w.id === paperAnalysisId)?.published;
    const exported = withReportExport(entry.draft, workspace);
    let workflow = analysis?.modulePorts?.outputs?.includes("existing_contributions") ? withContributionOutput(exported, analysis.id) : exported;
    if (!workflow.nodes.some(n => n.id === "export_papers"))
      workflow = withPaperFiles(workflow, workspace, pdfTools || await installPaperExportTools(desk));
    settings = await updatePublished(desk, settings, entry, workflow);
  }
  if (!existing && processing?.folderId) await desk.organizeWorkflows({
    revision: settings.revision, action: "move", id: workflowId, folderId: processing.folderId,
  });
  if (!pdfTools) await upgradeWorkspacePaperResearch(desk, await desk.platform.read(), workflowId);
  return { id: workflowId, name: entry.draft.name, existing, enabled: isWorkflowEnabled(entry) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const desk = new DeskService({ home: process.env.AUTOLOOP_DESK_HOME });
  console.log(JSON.stringify(await installPaperResearch(desk)));
}
