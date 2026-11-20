import path from "node:path";
import { pathToFileURL } from "node:url";
import { DeskService } from "../../backend/service.mjs";
import { isConnectedAgent } from "../../shared/agents.mjs";
import { createWorkflow } from "../../shared/workflows.mjs";
import { installPaperTool, installZoteroTool, paperPackageCommand } from "../paper-download/install.mjs";

const name = "论文翻译";

export function translationWorkflow({ script, zotero, bridge, command = paperPackageCommand("pdf2zh-next==2.10.2", "pdf2zh_next") }) {
  const workflow = createWorkflow("", "code");
  Object.assign(workflow, {
    name,
    description: "最多输入 5 篇，使用 DeepSeek Harness 并行翻译，生成中文版和中英对照版并存回 Zotero。",
  });
  workflow.fields[0].description = "每行输入一篇 DOI 或 Zotero 条目链接，一次输入 1–5 篇";
  workflow.fields.push(
    { name: "papers", type: "list", default: [], reducer: "replace", description: "已定位的 Zotero 论文" },
    { name: "lookup_errors", type: "list", default: [], reducer: "replace", description: "未定位的条目" },
  );
  const sharedCode = `from pathlib import Path\nfrom runpy import run_path\nrecipe = run_path(${JSON.stringify(script)})\nzotero_file = Path(${JSON.stringify(zotero)})\ncommon = run_path(str(zotero_file))`;
  workflow.nodes = [
    { id: "resolve", name: "定位 Zotero 原文", type: "python", x: 300, y: 110,
      code: `${sharedCode}\nreturn recipe["resolve"](state, common, zotero_file.parent)` },
    { id: "translate", name: "并行翻译并归档", type: "python", x: 610, y: 110,
      code: `${sharedCode}\nreturn recipe["batch"](state, context.request, common, zotero_file.parent, ${JSON.stringify(command)}, ${JSON.stringify(bridge)})` },
  ];
  workflow.edges = [
    { id: "start-resolve", source: "__start__", target: "resolve" },
    { id: "resolve-translate", source: "resolve", target: "translate" },
    { id: "translate-end", source: "translate", target: "__end__" },
  ];
  return workflow;
}

export async function installPaperTranslation(desk = new DeskService({ home: process.env.AUTOLOOP_DESK_HOME }), { update = false } = {}) {
  if (process.platform !== "win32") throw new Error("论文翻译工作流需要 Windows 上的 Zotero 桌面应用。");
  const configuration = await desk.platform.read();
  const existing = configuration.workflows.find(entry => [entry.draft.name, entry.published?.name].includes(name));
  if (existing && !update) return { id: existing.id, name, enabled: existing.enabled, existing: true };
  if (!configuration.agents.some(agent => agent.id === "dsh" && isConnectedAgent(agent))) {
    throw new Error("请先在 Autoloop 接入 DeepSeek Harness。");
  }
  const [script, zotero, bridge] = await Promise.all([
    installPaperTool(desk, new URL("workflow.py", import.meta.url), "paper_translate", "py"),
    installZoteroTool(desk),
    installPaperTool(desk, new URL("segment.mjs", import.meta.url), "paper_translate_segment", "mjs"),
  ]);
  const recipe = translationWorkflow({ script, zotero, bridge });
  const workflow = existing?.draft || recipe;
  if (existing) {
    for (const node of recipe.nodes) {
      const target = workflow.nodes.find(candidate => candidate.id === node.id && candidate.type === node.type);
      if (!target || !target.code.includes(`recipe["${node.id === "resolve" ? "resolve" : "batch"}"]`)) {
        throw new Error("同名工作流的翻译节点结构已更改，请从原工作流迁移。");
      }
      target.code = node.code;
    }
  }
  const enabled = existing?.enabled ?? true;
  await desk.saveWorkflow({ revision: configuration.revision, workflow, publish: enabled });
  return { id: workflow.id, name, enabled, agent: "dsh", updated: Boolean(existing) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  console.log(JSON.stringify(await installPaperTranslation(undefined, { update: process.argv.includes("--update") })));
}
