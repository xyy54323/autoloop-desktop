import path from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { DeskService } from "../../backend/service.mjs";
import { createWorkflow } from "../../shared/workflows.mjs";
import { installZoteroTool, upgradePaperDownloadOutput } from "../paper-download/install.mjs";

const name = "论文处理";

export function paperProcessingWorkflow(download, translate) {
  const workflow = createWorkflow("", "code");
  workflow.name = name;
  workflow.description = "按研究方向检索并下载论文到 Zotero，再为保存了原文的论文生成中文版和中英对照版。";
  workflow.cwd = download.cwd || translate.cwd || "";
  workflow.fields[0].description = "研究方向、研究问题或项目简介";
  workflow.fields.push(
    { name: "project", type: "string", default: "", input: true, reducer: "replace", description: "Zotero 项目名称" },
    { name: "downloaded_refs", type: "list", default: [], reducer: "replace", description: "可翻译的 Zotero 原文附件" },
    ...["download_summary", "first_batch", "second_batch", "first_summary", "second_summary"]
      .map(name => ({ name, type: "string", default: "", reducer: "replace" })),
  );
  workflow.modulePorts = { inputs: ["input", "project"], outputs: ["output"] };
  const call = (id, label, source, inputs, outputs, x) => ({
    id, name: label, type: "module", moduleId: source.id, moduleVersion: source.publishedAt,
    inputs, outputs, x, y: 110,
  });
  workflow.nodes = [
    call("download", "论文下载", download, { input: "input", project: "project" }, { output: "download_summary", downloaded_refs: "downloaded_refs" }, 300),
    { id: "batch", name: "按原文链接分批", type: "python", x: 555, y: 110, code: [
      'refs = list(dict.fromkeys(state["downloaded_refs"]))',
      'if len(refs) > 10:',
      '    raise ValueError("论文下载返回超过 10 篇原文，请核对筛选节点。")',
      'return {"first_batch": "\\n".join(refs[:5]), "second_batch": "\\n".join(refs[5:])}',
    ].join("\n") },
    call("translate_first", "论文翻译 · 第一批", translate, { input: "first_batch" }, { output: "first_summary" }, 810),
    call("translate_second", "论文翻译 · 第二批", translate, { input: "second_batch" }, { output: "second_summary" }, 1065),
    { id: "summarize", name: "汇总处理结果", type: "python", x: 1320, y: 110, code: [
      'sections = [state["download_summary"]]',
      'if state["first_summary"]:',
      '    sections.append("### 论文翻译 · 第一批\\n" + state["first_summary"])',
      'if state["second_summary"]:',
      '    sections.append("### 论文翻译 · 第二批\\n" + state["second_summary"])',
      'if not state["first_batch"]:',
      '    sections.append("本次没有可翻译的原文 PDF。")',
      'return {"output": "\\n\\n".join(filter(None, sections))}',
    ].join("\n") },
  ];
  workflow.edges = [
    ["__start__", "download"], ["download", "batch"],
    ["batch", "translate_first", "first_batch"], ["batch", "summarize"],
    ["translate_first", "translate_second", "second_batch"], ["translate_first", "summarize"],
    ["translate_second", "summarize"], ["summarize", "__end__"],
  ].map(([source, target, field], id) => ({
    id: String(id), source, target, ...(field && { condition: { field, op: "truthy" } }),
  }));
  return workflow;
}

function publishedEntry(entries, name) {
  const entry = entries.find(item => item.published?.name === name);
  if (!entry) throw new Error(`请先启用并发布「${name}」。`);
  return entry;
}

function assertPublishedDraft(entry) {
  const { publishedAt, modules, ...definition } = entry.published;
  if (!isDeepStrictEqual(entry.draft, definition))
    throw new Error(`「${entry.draft.name}」含未发布的修改，请先在桌面核对。`);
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

export async function installPaperProcessing(desk = new DeskService({ home: process.env.AUTOLOOP_DESK_HOME })) {
  let settings = await desk.platform.read();
  const existing = settings.workflows.find(entry => entry.draft.name === name);
  if (existing) {
    if (existing.published?.nodes.some(node => node.type === "module" && node.id === "download"))
      return { id: existing.id, name, enabled: existing.enabled, existing: true };
    throw new Error("已有同名工作流，请核对后再安装。");
  }
  const download = publishedEntry(settings.workflows, "论文下载");
  const translate = publishedEntry(settings.workflows, "论文翻译");
  assertPublishedDraft(download);
  assertPublishedDraft(translate);

  const upgraded = upgradePaperDownloadOutput(download.draft, await installZoteroTool(desk));
  await publishPorts(desk, download, upgraded, ["input", "project"], ["output", "downloaded_refs"], settings.revision);
  settings = await desk.platform.read();
  const latestTranslation = publishedEntry(settings.workflows, "论文翻译");
  assertPublishedDraft(latestTranslation);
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
