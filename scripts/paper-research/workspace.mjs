import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { installPaperTool, installZoteroTool } from "../paper-download/install.mjs";
import { isWorkflowEnabled } from "../../shared/workflow-status.mjs";
import { resolveWorkflowModules } from "../../shared/workflow-modules.mjs";

const setup = (file, name = "recipe") => `${name} = run_path(${JSON.stringify(file)})`;
const code = (file, body, imports = []) => ["from runpy import run_path", setup(file), ...imports, body].join("\n");
const node = (flow, id) => {
  const found = flow.nodes.find(n => n.id === id);
  if (!found) throw new Error(`「${flow.name}」缺少 ${id} 节点，无法切换到工作区。`);
  return found;
};
const describe = (flow, key, description) => {
  const field = flow.fields.find(f => f.name === key);
  if (field) field.description = description;
};
const moduleId = (entry, id) => entry?.published?.nodes.find(n => n.id === id)?.moduleId;

function canMigrate(entry) {
  if (!isWorkflowEnabled(entry)) return false;
  const { publishedAt, ...active } = entry.published;
  const pins = Object.values(active.modules || {}).map(published => ({ id: published.id, published }));
  return Boolean(publishedAt && isDeepStrictEqual(resolveWorkflowModules(entry.draft, pins), active));
}

export async function upgradeWorkspacePaperResearch(desk, settings, researchId) {
  const byId = id => settings.workflows.find(w => w.id === id);
  const research = byId(researchId);
  const processing = byId(moduleId(research, "process_papers"));
  const download = byId(moduleId(processing, "download"));
  const translation = byId(moduleId(processing, "translate"));
  const analysis = byId(moduleId(research, "extract"));
  const entries = [download, translation, processing, analysis, research];
  if (!entries.every(canMigrate)) return settings;
  if (node(research.draft, "export_papers").code.includes('recipe["list_local_papers"]')) return settings;

  const workspace = JSON.stringify(path.join(desk.home, "desk", "paper-analysis-workspace"));
  const [exporter, search, translator, analyzer] = await Promise.all([
    installPaperTool(desk, new URL("./export.py", import.meta.url), "paper_research_export", "py"),
    installZoteroTool(desk),
    installPaperTool(desk, new URL("../paper-translate/workflow.py", import.meta.url), "paper_translate", "py"),
    installPaperTool(desk, new URL("../paper-analysis/workflow.py", import.meta.url), "paper_analysis", "py"),
  ]);
  const [down, trans, process, extract, root] = entries.map(entry => structuredClone(entry.draft));

  down.description = "检索开放论文并将原文 PDF 直接保存到工作区。";
  describe(down, "downloaded_refs", "工作区原文 PDF 路径");
  describe(down, "project", "兼容旧任务配置，论文输出使用当前工作区");
  const save = node(down, "save");
  save.name = "下载原文到工作区";
  save.code = code(exporter, `return recipe["download_to_workspace"](state, context, ${workspace}, download)`, [setup(search, "download")]);

  trans.description = "读取工作区原文 PDF，生成中文版和中英对照版。";
  describe(trans, "input", "每行填写一份工作区 PDF 路径，一次输入 1–5 篇");
  describe(trans, "papers", "工作区原文 PDF");
  const resolve = node(trans, "resolve");
  resolve.name = "定位工作区原文";
  resolve.code = code(exporter, `return recipe["resolve_local"](state, context, ${workspace})`);
  for (const slot of trans.nodes.filter(n => /^paper_[1-5]$/.test(n.id))) {
    if (slot.agentProcedure.includes('recipe["translate_local_slot"]')) continue;
    const args = slot.agentProcedure.match(/^return recipe\["translate_slot"\]\(state, context, common, zotero_file\.parent, (.*)\)$/m)?.[1];
    if (!args) throw new Error(`无法识别「${slot.name}」的翻译配置。`);
    slot.agentProcedure = code(exporter, `return recipe["translate_local_slot"](state, context, translate, ${args})`, [setup(translator, "translate")]);
  }
  node(trans, "archive").name = "保存译稿到工作区";
  node(trans, "archive").code = code(exporter, 'return recipe["archive_local"](state)');

  process.description = "下载原文到工作区，再分批生成中文版和中英对照版。";
  describe(process, "downloaded_refs", "工作区内可翻译的原文 PDF 路径");
  describe(process, "project", "兼容旧任务配置，论文输出使用当前工作区");

  extract.description = "读取工作区 PDF，逐篇分析论文并对照项目已有贡献。";
  describe(extract, "zotero_refs", "补充工作区原文 PDF 路径，每行一份");
  describe(extract, "downloaded_refs", "上游论文处理输出的本地原文 PDF 路径");
  for (const n of extract.nodes) {
    const property = n.type === "agent" ? "agentProcedure" : "code";
    if (n[property]) n[property] = n[property].replace(/^recipe = run_path\(.*\)$/m, () => setup(analyzer));
  }
  const prepare = node(extract, "prepare");
  prepare.name = "准备工作区论文队列";
  prepare.code = code(exporter, `return recipe["prepare_local"](state, context, ${workspace})`);

  root.description = "在工作区直接下载、翻译和分析论文，输出研究报告及本地 PDF 链接。";
  describe(root, "project", "兼容旧任务配置，论文输出使用当前工作区");
  describe(root, "downloaded_refs", "本轮下载的工作区原文 PDF 路径");
  describe(root, "zotero_refs", "可选补充的工作区 PDF 路径");
  const list = node(root, "export_papers");
  list.name = "汇总本轮论文文件";
  list.code = code(exporter, `return recipe["list_local_papers"](state, context, ${workspace})`);
  node(root, "export_report").code = code(exporter, `return recipe["export_report"](state, context, ${workspace})`);

  for (const workflow of [down, trans, process, extract, root]) {
    // Current module versions are resolved by saveWorkflow.
    if (!isDeepStrictEqual(byId(workflow.id).draft, workflow))
      settings = await desk.saveWorkflow({ revision: settings.revision, workflow, publish: true });
  }
  return settings;
}
