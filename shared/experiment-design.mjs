import { approvalSession } from "./approval-card.mjs";

export const experimentDesignId = "9667ead4-c459-4d4c-a71b-c2d0992bc7b8";
export const experimentPlanFile = "实验方案.md";
export const experimentConditionQuestion = "确认实验条件";
export const legacyExperimentConditionQuestion = "请核对并补充项目运行方式、部署位置和可用资源。";
export const experimentConditions = [
  ["run", "项目怎么运行", "启动方式、依赖服务、测试入口"],
  ["deployment", "项目部署在哪", "可用的主机、容器或测试环境"],
  ["resources", "有哪些资源可用", "设备、数据、算力或现有测试工具"],
];

export const isResearchResult = run => run?.status === "done" &&
  Array.isArray(run.state?.report_files) && run.state.report_files.includes("研究结论.md");

const pendingHeading = "## 待你确认";
const pendingLabel = /^(?:待(?:你|用户)?确认|需要(?:你|用户)?确认)(?:事项|项)?[：:。]?$/u;
const pendingMarker = /\*\*待(?:用户|你)确认[。:：]?\*\*|^待(?:用户|你)确认[。:：]/u;
const reviewHint = "请在审核意见里补充实际启动方式、可用部署环境和资源。";
const legacySelectionRequest = /输入未标明选中的创新点，以下按[^。\n]+。请确认选[^。\n]+，以及(实验对应的[^。\n]+。)/u;

export function formatExperimentConditionText(text = "", limit = Infinity) {
  const facts = [];
  const questions = [];
  let pending = false;
  let hint = "";
  for (const line of text.split(/\r?\n/u)) {
    if (line.trim() === reviewHint) {
      hint = reviewHint;
      continue;
    }
    const heading = /^ {0,3}#{1,6}\s+(.+?)\s*$/u.exec(line);
    if (heading) {
      pending = pendingLabel.test(heading[1]);
      if (pending) continue;
    }
    const content = line.trimStart().replace(/^(?:[-+*]|\d+[.)])\s+/u, "");
    const marker = pendingMarker.exec(content);
    if (marker) {
      if (marker.index) facts.push(line.slice(0, line.indexOf(content) + marker.index).trimEnd());
      const question = content.slice(marker.index + marker[0].length).replace(/^[：:。]?\s*/u, "");
      if (question) questions.push(`- ${question}`);
    } else {
      (pending ? questions : facts).push(line);
    }
  }
  let summary = facts.join("\n").trim();
  const items = questions.join("\n").trim();
  const footer = [items ? pendingHeading : "", items, hint].filter(Boolean).join("\n\n").slice(0, limit);
  const summaryLimit = limit - (footer ? footer.length + 2 : 0);
  if (summary.length > summaryLimit)
    summary = summaryLimit > 1 ? `${summary.slice(0, summaryLimit - 1).trimEnd()}…` : "";
  return [summary, footer].filter(Boolean).join("\n\n");
}

export function experimentConditionCardText(card) {
  return [experimentConditionQuestion, legacyExperimentConditionQuestion].includes(card.title) &&
    approvalSession(card) && card.options?.includes("确认条件")
    ? formatExperimentConditionText(card.text)
    : card.text;
}

export function experimentConditionApprovalText(run, text, limit) {
  if (run?.workflow?.id !== experimentDesignId) return text;
  if (run.interrupt?.node === "resource_supplement") {
    const notes = new Set(run.state?.resource_notes ?? []);
    const current = run.state?.approval_comments?.resource_review?.trim();
    if (current) notes.add(current);
    const received = notes.size ? `## 已收到的补充\n\n${[...notes].join("\n\n")}\n\n` : "";
    return `${received}有新的实验条件可以写在审核意见里，保存后交给盘点 Agent。`.slice(0, limit ?? Infinity);
  }
  if (run.interrupt?.node !== "resource_review") return text;
  const { research, own_ideas } = run.state ?? {};
  const hasSelection = research?.ideas?.length || own_ideas?.trim();
  // Older inventories sometimes mistook the selected list for candidates.
  const conditions = hasSelection ? text?.replace(legacySelectionRequest, "请补充$1") : text;
  return formatExperimentConditionText(conditions, limit);
}
