import path from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { DeskService } from "../../backend/service.mjs";
import { createWorkflow } from "../../shared/workflows.mjs";
import { resolveWorkflowModules } from "../../shared/workflow-modules.mjs";
import { installZoteroTool, upgradePaperDownloadSearch } from "../paper-download/install.mjs";

const name = "论文处理";

export function paperProcessingWorkflow(download, translate) {
  const workflow = createWorkflow("", "code");
  workflow.name = name;
  workflow.description = "按研究方向检索并下载论文到 Zotero，再为保存了原文的论文生成中文版和中英对照版。";
  workflow.cwd = download.cwd || translate.cwd || "";
  workflow.recursionLimit = 500;
  workflow.fields[0].description = "研究方向、研究问题或项目简介";
  workflow.fields.push(
    { name: "project", type: "string", default: "", input: true, reducer: "replace", description: "Zotero 项目名称" },
    { name: "downloaded_refs", type: "list", default: [], reducer: "replace", description: "可翻译的 Zotero 原文附件" },
    ...["download_summary", "batch_input", "batch_summary"]
      .map(name => ({ name, type: "string", default: "", reducer: "replace" })),
    { name: "processed_count", type: "number", default: 0, reducer: "replace", description: "已处理的原文数量" },
    { name: "translation_summaries", type: "list", default: [], reducer: "append", description: "各批翻译结果" },
  );
  workflow.modulePorts = { inputs: ["input", "project"], outputs: ["output", "downloaded_refs"] };
  const call = (id, label, source, inputs, outputs, x) => ({
    id, name: label, type: "module", moduleId: source.id, moduleVersion: source.publishedAt,
    inputs, outputs, x, y: 110,
  });
  workflow.nodes = [
    call("download", "论文下载", download, { input: "input", project: "project" }, { output: "download_summary", downloaded_refs: "downloaded_refs" }, 300),
    { id: "batch", name: "取下一批论文", type: "python", x: 555, y: 110, code: [
      'refs = list(dict.fromkeys(state["downloaded_refs"]))',
      'previous = state["batch_input"].splitlines()',
      'offset = state["processed_count"] + len(previous)',
      'return {',
      '    "processed_count": offset,',
      '    "batch_input": "\\n".join(refs[offset:offset + 5]),',
      '    "translation_summaries": [state["batch_summary"]] if previous else [],',
      '}',
    ].join("\n") },
    { ...call("translate", "论文翻译", translate, { input: "batch_input" }, { output: "batch_summary" }, 810), y: 275 },
    { id: "summarize", name: "汇总处理结果", type: "python", x: 810, y: 110, code: [
      'sections = [state["download_summary"]]',
      'for number, summary in enumerate(state["translation_summaries"], start=1):',
      '    if summary:',
      '        sections.append(f"### 论文翻译 · 第 {number} 批\\n{summary}")',
      'if not state["processed_count"]:',
      '    sections.append("本次没有可翻译的原文 PDF。")',
      'return {"output": "\\n\\n".join(filter(None, sections))}',
    ].join("\n") },
  ];
  workflow.edges = [
    ["__start__", "download"], ["download", "batch"],
    ["batch", "translate", { condition: { field: "batch_input", op: "truthy" }, label: "还有论文" }],
    ["batch", "summarize", { label: "处理完毕" }],
    ["translate", "batch", { feedback: true, label: "取下一批" }],
    ["summarize", "__end__"],
  ].map(([source, target, options], id) => ({ id: String(id), source, target, ...options }));
  return workflow;
}

function publishedEntry(entries, name) {
  const entry = entries.find(item => item.published?.name === name);
  if (!entry) throw new Error(`请先启用并发布「${name}」。`);
  return entry;
}

function assertPublishedDraft(entry, entries) {
  const { publishedAt, ...definition } = entry.published;
  if (!isDeepStrictEqual(resolveWorkflowModules(entry.draft, entries), definition))
    throw new Error(`「${entry.draft.name}」含未发布的修改，请先在桌面核对。`);
}

function upgradePaperProcessing(previous, download, translate) {
  const { nodes } = previous;
  const downloadNode = nodes.find(node => node.id === "download" && node.type === "module" && node.moduleId === download.id);
  const legacyTranslations = ["translate_first", "translate_second"].every(id =>
    nodes.some(node => node.id === id && node.type === "module" && node.moduleId === translate.id));
  const knownNodes = ["download", "batch", "translate_first", "translate_second", "summarize"];
  if (!downloadNode || !legacyTranslations || nodes.length !== knownNodes.length ||
      !knownNodes.every(id => nodes.some(node => node.id === id))) {
    throw new Error("「论文处理」节点已自定义，请先在桌面核对。");
  }
  const next = paperProcessingWorkflow(download, translate);
  const legacyFields = new Set(["first_batch", "second_batch", "first_summary", "second_summary"]);
  const keptFields = previous.fields.filter(field => !legacyFields.has(field.name));
  const keptNames = new Set(keptFields.map(field => field.name));
  next.nodes[0] = downloadNode;
  return {
    ...previous,
    fields: [...keptFields, ...next.fields.filter(field => !keptNames.has(field.name))],
    nodes: next.nodes,
    edges: next.edges,
    recursionLimit: next.recursionLimit,
  };
}

async function publishPorts(desk, entry, workflow, inputs, outputs, revision) {
  workflow.modulePorts = {
    inputs: [...new Set([...(workflow.modulePorts?.inputs || []), ...inputs])],
    outputs: [...new Set([...(workflow.modulePorts?.outputs || []), ...outputs])],
  };
  if (entry.published.publishedAt && isDeepStrictEqual(entry.draft, workflow)) return;
  const saved = await desk.saveWorkflow({ revision, workflow, publish: true });
  if (entry.enabled === false) await desk.setWorkflowEnabled({ revision: saved.revision, id: entry.id, enabled: false });
}

export async function publishPaperProcessingReferences(desk, settings) {
  const entry = settings.workflows.find(item => item.published?.name === name);
  if (!entry || entry.enabled === false || entry.published.modulePorts?.outputs?.includes("downloaded_refs")) return false;
  assertPublishedDraft(entry, settings.workflows);
  if (!entry.draft.fields.some(field => field.name === "downloaded_refs" && field.type === "list")) {
    throw new Error("「论文处理」缺少论文附件清单，请先更新该模块。");
  }
  await publishPorts(desk, entry, structuredClone(entry.draft), [], ["downloaded_refs"], settings.revision);
  return true;
}

export async function installPaperProcessing(desk = new DeskService({ home: process.env.AUTOLOOP_DESK_HOME })) {
  let settings = await desk.platform.read();
  const existing = settings.workflows.find(entry => entry.draft.name === name);
  const download = publishedEntry(settings.workflows, "论文下载");
  const translate = publishedEntry(settings.workflows, "论文翻译");
  if (existing) {
    if (!existing.published) throw new Error("已有同名未发布工作流，请核对后再安装。");
    assertPublishedDraft(existing, settings.workflows);
    if (existing.draft.nodes.some(node => node.id === "translate" && node.type === "module" && node.moduleId === translate.id)) {
      const updated = await publishPaperProcessingReferences(desk, settings);
      return { id: existing.id, name, enabled: existing.enabled, existing: true, updated };
    }
    const workflow = upgradePaperProcessing(existing.draft, download.published, translate.published);
    const ports = existing.draft.modulePorts;
    workflow.modulePorts = {
      inputs: ports?.inputs || ["input", "project"],
      outputs: [...new Set([...(ports?.outputs || ["output"]), "downloaded_refs"])],
    };
    const saved = await desk.saveWorkflow({ revision: settings.revision, workflow, publish: true });
    if (existing.enabled === false)
      await desk.setWorkflowEnabled({ revision: saved.revision, id: workflow.id, enabled: false });
    return { id: workflow.id, name, enabled: existing.enabled !== false, updated: true };
  }
  assertPublishedDraft(download, settings.workflows);
  assertPublishedDraft(translate, settings.workflows);

  const upgraded = upgradePaperDownloadSearch(download.draft, await installZoteroTool(desk));
  await publishPorts(desk, download, upgraded, ["input", "project"], ["output", "downloaded_refs"], settings.revision);
  settings = await desk.platform.read();
  const latestTranslation = publishedEntry(settings.workflows, "论文翻译");
  assertPublishedDraft(latestTranslation, settings.workflows);
  await publishPorts(desk, latestTranslation, structuredClone(latestTranslation.draft), ["input"], ["output"], settings.revision);

  settings = await desk.platform.read();
  const workflow = paperProcessingWorkflow(
    publishedEntry(settings.workflows, "论文下载").published,
    publishedEntry(settings.workflows, "论文翻译").published,
  );
  const saved = await desk.saveWorkflow({ revision: settings.revision, workflow, publish: true });
  return { id: workflow.id, name, enabled: saved.workflows.find(item => item.id === workflow.id).enabled };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  console.log(JSON.stringify(await installPaperProcessing()));
}
