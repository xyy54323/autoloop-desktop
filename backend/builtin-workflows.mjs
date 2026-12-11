import { createWorkflow, withApprovalComments } from "../shared/workflows.mjs";
import { AGENT_CATALOG } from "./external-agents.mjs";
import { createHash, randomUUID } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { replaceFile } from "../shared/atomic-file.mjs";
import { experimentDesignId } from "../shared/experiment-design.mjs";
import { upgradeExperimentDesign } from "./experiment-design.mjs";
import { experimentExecutionWorkflow } from "./experiment-execution.mjs";
import { experimentExecutionId } from "../shared/experiment-execution.mjs";

const weatherCode = `import json
import os
import re
import subprocess
from pathlib import Path
from urllib.parse import urlencode
from urllib.request import urlopen

city = re.sub(r"^(?:查询|查看|查一下|查)\\s*", "", state["input"].strip())
city = re.sub(r"\\s*天气[？?。！!]*$", "", city).strip()
if not 2 <= len(city) <= 80:
    return {"output": "请输入要查询的城市，例如：北京。"}

def fetch_json(url, params):
    address = url + "?" + urlencode(params)
    curl = Path(os.environ.get("SystemRoot", "C:/Windows")) / "System32" / "curl.exe"
    if os.name == "nt" and curl.is_file():
        response = subprocess.run(
            [str(curl), "--disable", "--silent", "--show-error", "--fail", "--proto", "=https",
             "--max-time", "10", "--max-filesize", "256000", address],
            check=True, capture_output=True, timeout=12,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        return json.loads(response.stdout)
    with urlopen(address, timeout=10) as response:
        return json.loads(response.read(256_000))

try:
    locations = fetch_json("https://geocoding-api.open-meteo.com/v1/search",
                           {"name": city, "count": 1, "language": "zh"}).get("results", [])
    if not locations:
        return {"output": "没有找到该城市。请试试城市全名，或用逗号加上国家或省份。"}
    location = locations[0]
    weather = fetch_json("https://api.open-meteo.com/v1/forecast",
                         {"latitude": location["latitude"], "longitude": location["longitude"], "timezone": "auto",
                          "current": "temperature_2m,relative_humidity_2m,wind_speed_10m"})
    current = weather["current"]
    place = " · ".join(dict.fromkeys(location[key] for key in ("name", "admin1", "country") if location.get(key)))
    return {"output": f"**{place}** · 当地时间 {current['time'].replace('T', ' ')}\\n\\n"
             f"- 气温：{current['temperature_2m']} °C\\n"
             f"- 相对湿度：{current['relative_humidity_2m']}%\\n"
             f"- 风速：{current['wind_speed_10m']} km/h\\n\\n"
             "数据来源：[Open-Meteo](https://open-meteo.com/)"}
except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
    raise ValueError("天气服务暂时无法返回有效数据，请检查网络后重试。") from None`;

function weatherWorkflow() {
  const flow = createWorkflow("", "code");
  return {
    ...flow, id: "aaf62b1a-4205-4593-9a0f-5e2413256c07", name: "天气查询",
    description: "输入城市名，查看当地气温、湿度和风速。使用 Open-Meteo，无需接入 Agent。",
    nodes: [{ ...flow.nodes[0], name: "查询当地天气", code: weatherCode }],
  };
}

const developmentId = "a0a9ca17-84b2-4978-bbfc-81e5dfa38c7a";
const simplifiedDevelopmentDigest = "b2b8d4cddaf1adccd32655fa2440bc97426d41cf0bea5d60600ba6db725ee3b0";
const developmentPrompt = [
  "在用户选择的工作区处理开发任务。首轮只读检查；若需要修改，列出范围与验证办法，等待批准。",
  "方案被拒绝并收到意见时只修订方案。方案获批后，仅实施已批准的内容并验证。有人工作结果审核意见时，根据意见返修，然后给出完整结果。",
  "输出一个 JSON 对象，包含 result（完整正文）、needs_review（布尔值）、review_reason（审核原因）。仅在结果为待执行方案时另外填 continue_after_approval: true 和 needs_review: true。",
].join("\n");
const processDevelopment = `from copy import copy
decision = state.get("plan_decision")
comments = state.get("approval_comments", {})
if decision == "拒绝" and not comments.get("approve_plan", "").strip():
    return {"codex_result": json.dumps({"result": "执行方案已拒绝。", "needs_review": False}, ensure_ascii=False)}
permission = "edit" if decision == "同意" or (state.get("revise_review") and state.get("execution_approved")) else "read"
node_id = context.current_node.get()
node = context.nodes[node_id]
scoped = copy(context)
scoped.nodes = {**context.nodes, node_id: {**node, "workspaceAccess": permission}}
return scoped.agent(node["agentId"], node["prompt"], node["outputField"], state, node["inputFields"],
                    run_session="basic-development")`;
const reviewDevelopment = `raw = state["codex_result"].strip()
lines = raw.splitlines()
fence = chr(96) * 3
if len(lines) >= 2 and lines[0].strip().lower() in (fence, fence + "json") and lines[-1].strip() == fence:
    raw = "\\n".join(lines[1:-1])
try:
    result = json.loads(raw)
except ValueError:
    result = None
mode = "review"
if not isinstance(result, dict) or not isinstance(result.get("result"), str) or not isinstance(result.get("needs_review"), bool):
    output = "Codex 未给出可读取的审核判断。\\n\\n" + state["codex_result"]
else:
    output = result["result"].strip() or "Codex 未返回正文。"
    if result.get("continue_after_approval") is True:
        mode = "execute"
    elif result["needs_review"] is False and result["result"].strip():
        mode = "none"
    if mode != "none" and isinstance(result.get("review_reason"), str) and result["review_reason"].strip():
        output += "\\n\\n审核原因：" + result["review_reason"].strip()
approved = state.get("execution_approved", False)
if state.get("plan_decision") == "同意":
    approved = True
elif state.get("plan_decision") == "拒绝":
    mode = "execute" if state.get("approval_comments", {}).get("approve_plan", "").strip() else "none"
if mode == "execute":
    approved = False
return {"output": output, "approval_mode": mode, "execution_approved": approved,
        "plan_decision": "", "review_decision": "", "revise_review": False}`;

function developmentWorkflow() {
  const flow = createWorkflow("codex");
  const field = (name, type = "string", initial = "") => ({ name, type, default: initial, reducer: "replace" });
  const edge = (source, target, options = {}) => ({ id: `${source}-${target}`, source, target, autoRoute: true, ...options });
  return withApprovalComments({
    ...flow, id: developmentId, name: "基础开发",
    description: "Codex 处理开发任务，按需确认执行方案或人工审核结果，审核意见可交回 Codex 返修。",
    fields: [...flow.fields, field("codex_result"), field("approval_mode", "string", "none"),
      field("review_decision"), field("plan_decision"), field("revise_review", "boolean", false),
      field("execution_approved", "boolean", false)],
    positions: { start: { x: 24, y: 214 }, end: { x: 930, y: 214 } },
    nodes: [
      { ...flow.nodes[0], name: "Codex 处理", workspaceAccess: "edit", tools: [], x: 168, y: 198,
        prompt: developmentPrompt, agentProcedure: processDevelopment, outputField: "codex_result",
        inputFields: ["input", "output", "review_decision", "plan_decision", "approval_comments"] },
      { id: "review_check", name: "审核判断", type: "python", x: 412, y: 198, code: reviewDevelopment },
      { id: "approve_plan", name: "批准执行方案", type: "approval", x: 412, y: 24,
        question: "是否同意按此方案继续执行？", options: ["同意", "拒绝"], outputField: "plan_decision" },
      { id: "review", name: "人工审核", type: "approval", x: 412, y: 372,
        question: "开发结果是否通过审核？", options: ["通过", "要求修改", "终止"], outputField: "review_decision" },
      { id: "review_dispatch", name: "审核分流", type: "python", x: 686, y: 372, code:
        `decision = state["review_decision"]
comment = state.get("approval_comments", {}).get("review", "").strip()
return {"revise_review": decision == "要求修改" or (decision == "通过" and bool(comment))}` },
      { id: "finish", name: "完成", type: "python", x: 686, y: 198, code:
        `decision = state["review_decision"]
return {"output": "审核结果 · " + decision + "\\n\\n" + state["output"]} if decision else {}` },
    ],
    edges: [
      edge("__start__", "process"), edge("process", "review_check"),
      edge("review_check", "approve_plan", { label: "需要批准方案", condition: { field: "approval_mode", op: "eq", value: "execute" } }),
      edge("review_check", "review", { label: "需要人工审核", condition: { field: "approval_mode", op: "eq", value: "review" } }),
      edge("review_check", "finish", { label: "无需审核" }),
      edge("approve_plan", "process", { label: "交回 Codex", feedback: true }),
      edge("review", "review_dispatch"),
      edge("review_dispatch", "process", { label: "交回 Codex", feedback: true, condition: { field: "revise_review", op: "eq", value: true } }),
      edge("review_dispatch", "finish", { label: "完成审核" }),
      edge("finish", "__end__"),
    ],
  });
}

export function initialPlatform(rules = {}, workflows = []) {
  const agents = AGENT_CATALOG.map(agent => {
    const previous = Object.values(rules.agents || {}).find(entry => entry.use === agent.id);
    return { ...agent, enabled: Boolean(previous), program: previous?.program || "", installed: false,
      access: previous?.access || "read", timeout: previous?.timeout || 30, model: previous?.model || "" };
  });
  return { version: 1, agents, workflows,
    router: { mode: "ask", agentId: "", instruction: "根据用户任务选择最合适的已启用工作流，不修改工作流，不直接执行具体业务。" } };
}

export function initialInstalledPlatform() {
  const development = developmentWorkflow(), weather = weatherWorkflow();
  return initialPlatform({}, [
    { id: development.id, draft: development, enabled: false, errors: [] },
    { id: weather.id, draft: weather, enabled: true, errors: [], published: { ...weather, publishedAt: weather.createdAt } },
    executionEntry(),
  ]);
}

function executionEntry() {
  const workflow = experimentExecutionWorkflow();
  return { id: workflow.id, draft: workflow, enabled: true, errors: [], published: { ...workflow, publishedAt: workflow.createdAt } };
}

function templateDigest({ createdAt, publishedAt, ...template }) {
  return createHash("sha256").update(JSON.stringify(template)).digest("hex");
}

export async function refreshInstalledBuiltIns(home) {
  const file = path.join(home, "desk", "platform.json");
  const raw = await readFile(file, "utf8").catch(error => { if (error.code !== "ENOENT") throw error; });
  if (!raw) return;
  const data = JSON.parse(raw);
  const entry = data.workflows?.find(item => item.id === developmentId);
  let changed = false;
  if (entry?.draft && templateDigest(entry.draft) === simplifiedDevelopmentDigest &&
      (!entry.published || templateDigest(entry.published) === simplifiedDevelopmentDigest)) {
    const template = { ...developmentWorkflow(), createdAt: entry.draft.createdAt };
    entry.draft = template;
    if (entry.published) entry.published = { ...template, publishedAt: new Date().toISOString() };
    changed = true;
  }
  const design = data.workflows?.find(item => item.id === experimentDesignId);
  if (design) {
    const draft = upgradeExperimentDesign(design.draft);
    const published = upgradeExperimentDesign(design.published);
    if (draft !== design.draft || published !== design.published) {
      design.draft = draft;
      if (published !== design.published) design.published = {
        ...published, publishedAt: new Date(Math.max(Date.now(), (Date.parse(design.published.publishedAt) || 0) + 1)).toISOString(),
      };
      design.updatedAt = new Date().toISOString();
      changed = true;
    }
  }
  if (Array.isArray(data.workflows) && !data.workflows.some(item => item.id === experimentExecutionId)) {
    data.workflows.push(executionEntry());
    changed = true;
  }
  if (!changed) return;
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(data, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    await replaceFile(temporary, file, { beforeReplace: async () => {
      if (await readFile(file, "utf8") !== raw) throw new Error("工作流配置在升级过程中已变化，请重试。");
    } });
  } finally {
    await unlink(temporary).catch(() => {});
  }
}
