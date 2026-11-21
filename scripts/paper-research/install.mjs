import path from "node:path";
import { pathToFileURL } from "node:url";
import { DeskService } from "../../backend/service.mjs";
import { createWorkflow } from "../../shared/workflows.mjs";
import { isWorkflowEnabled } from "../../shared/workflow-status.mjs";
import { paperAnalysisId } from "../paper-analysis/install.mjs";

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
      code: 'return {"output": state["processing_summary"] or "本轮没有可分析的论文。"}' },
  ];
  flow.edges = [
    ["__start__", "prepare"], ["prepare", "process_papers"], ["process_papers", "check_papers"],
    ["check_papers", "extract", { label: "有论文", condition: { field: "downloaded_refs", op: "truthy" } }],
    ["check_papers", "no_papers", { label: "无论文" }], ["extract", "__end__"], ["no_papers", "__end__"],
  ].map(([source, target, options]) => ({ id: source + "-" + target, source, target, autoRoute: true, ...options }));
  return flow;
}

export async function installPaperResearch(desk) {
  let settings = await desk.platform.read();
  let entry = settings.workflows.find(item => item.id === workflowId);
  const existing = Boolean(entry);
  const processing = settings.workflows.find(entry => entry.published?.name === "论文处理");
  if (!entry) {
    const analysis = settings.workflows.find(item => item.id === paperAnalysisId);
    if (!isWorkflowEnabled(processing) || !isWorkflowEnabled(analysis))
      throw new Error("请先发布并启用论文处理与论文提取工作流。");
    const workspace = path.join(desk.home, "desk", "paper-analysis-workspace");
    const workflow = paperResearchWorkflow(processing.published, analysis.published, workspace);
    settings = await desk.saveWorkflow({ workflow, revision: settings.revision, publish: true });
    entry = settings.workflows.find(item => item.id === workflowId);
  }
  if (processing?.folderId && !entry.folderId) await desk.organizeWorkflows({
    revision: settings.revision, action: "move", id: workflowId, folderId: processing.folderId,
  });
  return { id: workflowId, name: entry.draft.name, existing, enabled: isWorkflowEnabled(entry) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const desk = new DeskService({ home: process.env.AUTOLOOP_DESK_HOME });
  console.log(JSON.stringify(await installPaperResearch(desk)));
}
