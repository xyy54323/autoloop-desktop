import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { executeAgent } from "./agent-call.mjs";
import { tools } from "../shared/tools.mjs";

async function callTool(home, input) {
  const service = JSON.parse(await readFile(path.join(home, "desk", "tool-service.json"), "utf8"));
  if (!Number.isInteger(service.port) || service.port < 1 || service.port > 65535 || !/^[a-f0-9]{64}$/.test(service.token))
    throw new Error("工具服务地址无效。");
  const response = await fetch(`http://127.0.0.1:${service.port}/invoke`, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
    headers: { Authorization: `Bearer ${service.token}`, "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "工具调用失败。");
  return result;
}

function toolRequest(text) {
  const plain = text.trim().replace(/^```(?:json)?\s*\n([\s\S]*?)\n```$/i, "$1");
  try {
    const value = JSON.parse(plain);
    return value && Object.keys(value).length === 1 && typeof value.autoloop_tool === "string" ? value.autoloop_tool : null;
  } catch { return null; }
}

export async function executeWorkflowAgent(job, execute = executeAgent, invoke = callTool) {
  const allowed = tools.filter(tool => job.tools.includes(tool.id));
  if (!allowed.length) return execute(job);
  const usage = {};
  const results = [];
  for (let step = 0; step <= allowed.length; step++) {
    const remaining = allowed.filter(tool => !results.some(result => result.tool === tool.id));
    const instruction = remaining.length
      ? '需要调用一个工具时，先只返回一个 JSON 对象 {"autoloop_tool":"工具编号"}。工具结果会在下一轮提供。'
      : "你已收到工具结果，请按原任务要求给出最终输出。";
    const result = await execute({
      ...job, cacheFile: `${job.cacheFile}.tool-${step}`,
      prompt: `${job.prompt}\n\n本节点的 Autoloop 工具：${JSON.stringify(remaining.map(({ id, description }) => ({ id, description })))}\n${instruction}\n已返回的工具结果：${JSON.stringify(results)}`,
    });
    for (const [key, value] of Object.entries(result.usage || {})) {
      if (typeof value === "number") usage[key] = (usage[key] || 0) + value;
    }
    const tool = toolRequest(result.text);
    if (!tool) return { ...result, usage };
    if (!remaining.some(entry => entry.id === tool)) throw new Error("本节点请求了未分配或已调用的工具。");
    const file = `${job.cacheFile}.tool-${step}-result`;
    let output;
    try { output = JSON.parse(await readFile(file, "utf8")); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      try { output = await invoke(job.home, { runId: job.runId, nodeId: job.nodeId, tool }); }
      catch (error) { output = { error: error.message }; }
      await writeFile(file, JSON.stringify(output), { flag: "wx", mode: 0o600 });
    }
    results.push({ tool, ...output });
  }
  throw new Error("Agent 在工具调用后没有返回任务结果。");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    let input = "";
    for await (const chunk of process.stdin) input += chunk;
    console.log(JSON.stringify(await executeWorkflowAgent(JSON.parse(input))));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
