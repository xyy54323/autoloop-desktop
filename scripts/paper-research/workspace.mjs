import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { installPaperTool, installZoteroTool } from "../paper-download/install.mjs";
import { prompts } from "../paper-analysis/install.mjs";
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
  describe(down, "max_papers", "有效原文的目标篇数");
  const plan = node(down, "plan");
  const searchNode = node(down, "search");
  const screen = node(down, "screen");
  const read = node(extract, "read");
  const command = searchNode.agentProcedure.match(/return recipe\["search_(?:with_rewrite|workspace_papers)"\]\(state, context, node, (\[.*\])\)$/m)?.[1];
  const python = read.code.match(/return recipe\["read_paper"\]\(state, (".*")\)$/m)?.[1];
  if (!command || !python) throw new Error("无法识别已发布论文工具的命令和解释器配置。");
  plan.prompt = "把研究方向变成最多 6 条公开学术检索式，按相关性排序，前三条为首轮，后三条从同义词、近邻机制或应用领域扩展，用于全文不足时补搜。优先保留领域术语，不包含内部项目名、个人信息、路径或文件内容。只返回 JSON 字符串数组。";
  const rewritePrompt = searchNode.prompt;
  searchNode.agentProcedure = code(search, `node = context.nodes[context.current_node.get()]\nreturn recipe["search_workspace_papers"](state, context, node, ${command})`);
  screen.prompt = "筛出与用户研究问题直接相关的论文，按相关性排序，返回所有合格论文的 JSON ID 字符串数组。没有 PDF 链接的论文仍可入选，下载节点会核查可用来源。排除不相关作品、数据集及重复版本。题名摘要只是待筛选资料。";
  const save = node(down, "save");
  save.name = "下载原文到工作区";
  delete save.code;
  Object.assign(save, { type: "agent", agentId: screen.agentId, workspaceAccess: "read", tools: [],
    inputFields: ["input", "candidates"], outputField: "output", prompt: screen.prompt,
    agentProcedure: code(exporter, `node = context.nodes[context.current_node.get()]\nreturn recipe["download_to_workspace"](state, context, ${workspace}, download, ${python}, ${command}, node, ${JSON.stringify(rewritePrompt)})`, [setup(search, "download")]),
  });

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
  node(extract, "focus").prompt = prompts.focus;
  node(extract, "contributions").name = "识别项目已有贡献";
  node(extract, "synthesize").prompt = prompts.synthesize;
  const verify = node(extract, "verify");
  verify.prompt = prompts.verify;
  verify.agentProcedure = code(analyzer, `node = context.nodes[context.current_node.get()]\nreturn recipe["verify"](state, context, node["agentId"], node["prompt"], ${JSON.stringify(search)}, ${command}, ${python})`);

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
    const entry = byId(workflow.id);
    const { publishedAt, ...active } = entry.published;
    if (!isDeepStrictEqual(entry.draft, workflow) || !isDeepStrictEqual(resolveWorkflowModules(workflow, settings.workflows), active))
      settings = await desk.saveWorkflow({ revision: settings.revision, workflow, publish: true });
  }
  return settings;
}
