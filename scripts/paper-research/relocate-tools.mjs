import path from "node:path";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";

// The paper installers embed JSON-quoted absolute paths in Python nodes.
// Only relocate content-addressed files installed under desk/workflow-tools.
export async function relocatePaperTools(workflow, directory) {
  const draft = structuredClone(workflow);
  const replacements = new Map();
  for (const node of draft.nodes) {
    for (const property of ["code", "agentProcedure"]) {
      const code = node[property];
      if (!code?.includes("workflow-tools")) continue;
      for (const [literal] of code.matchAll(/"(?:[^"\\\r\n]|\\.)*"/g)) {
        if (!literal.includes("workflow-tools")) continue;
        let source;
        try { source = JSON.parse(literal); } catch { continue; }
        const normalized = source.replaceAll("\\", "/");
        const match = normalized.match(/\/desk\/workflow-tools\/(paper_(?:download|translate|translate_segment|analysis|research_export)_([0-9a-f]{16})\.(?:py|mjs))$/);
        if (!match || !path.isAbsolute(source)) continue;
        const destination = path.join(directory, match[1]);
        if (path.relative(source, destination) === "" || replacements.has(literal)) continue;
        const content = await readFile(destination);
        if (!createHash("sha256").update(content).digest("hex").startsWith(match[2]))
          throw new Error("论文工具内容与文件名校验值不符：" + destination);
        replacements.set(literal, JSON.stringify(destination));
      }
      for (const [from, to] of replacements) node[property] = node[property].replaceAll(from, to);
    }
  }
  return replacements.size ? draft : workflow;
}
