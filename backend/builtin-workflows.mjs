import { createWorkflow, withApprovalComments } from "../shared/workflows.mjs";
import { AGENT_CATALOG } from "./external-agents.mjs";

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

function developmentWorkflow() {
  const flow = createWorkflow("codex", "approval");
  const [plan, approval] = flow.nodes;
  const execute = {
    ...plan, id: "execute", name: "实施并验证", workspaceAccess: "edit", tools: [], x: 820,
    inputFields: ["input", "output"],
    prompt: "在当前工作区实施用户已批准的方案。尽量只做相关改动，运行适用检查，汇报变更和验证结果。\n任务：{{input}}\n批准的方案：{{output}}",
  };
  return withApprovalComments({
    ...flow, id: "a0a9ca17-84b2-4978-bbfc-81e5dfa38c7a", name: "基础开发",
    description: "只读检查项目并拟定方案，经人工确认后实施和验证。",
    nodes: [
      { ...plan, name: "检查项目并给出方案", workspaceAccess: "read", tools: [],
        prompt: "只读检查当前工作区，给出可执行方案、会改的范围和验证方法。当前阶段只规划。\n任务：{{input}}" },
      { ...approval, name: "批准开发方案", question: "是否按此方案修改工作区？", options: ["批准实施", "取消"] },
      execute,
    ],
    edges: [
      flow.edges[0], flow.edges[1],
      { id: "approve-execute", source: "approve", target: "execute", condition: { field: "approved", op: "eq", value: true }, label: "批准实施" },
      { ...flow.edges[2], label: "取消" },
      { id: "execute-end", source: "execute", target: "__end__" },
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
  ]);
}
