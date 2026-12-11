import { isResearchResult } from "../shared/experiment-design.mjs";

export function workflowResultFiles(run, escape) {
  const files = run?.status === "done" && run.state?.report_files;
  if (!Array.isArray(files) || !files.length) return "";
  return `<div class="form-field"><label>结果文件</label>${files.map(name =>
    `<button type="button" class="button" data-workflow-result="${escape(name)}">${escape(name)}</button>`).join("")}${isResearchResult(run) ? '<button type="button" class="button primary" data-experiment-design>设计实验</button>' : ""}</div>`;
}
