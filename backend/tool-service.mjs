import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, realpath, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { replaceFile } from "../shared/atomic-file.mjs";
import { toolEnabled } from "../shared/tools.mjs";
import { screenshotCommand } from "./desktop-capture.mjs";
import { progressLine, recentTaskProgress } from "./tool-progress.mjs";

async function approvedCapture(capture, request) {
  const input = request.replace(/^(?:请\s*)?(?:用|通过)[^\n]{1,40}?(?=截)/u, "");
  const command = screenshotCommand(input);
  if (command?.target === "screen") return capture.primary();
  if (command?.target === "page" && capture.page) return capture.page();
  if (command?.target === "window") {
    const windows = await capture.windows(command.window);
    if (windows.length === 1) return capture.window(windows[0]);
    if (windows.length > 1) throw new Error("找到多个窗口，请提供唯一的窗口标题。");
    throw new Error("找不到指定窗口。");
  }
  throw new Error("请在原任务里明确指定要截取的主屏或窗口。");
}

async function saveScreenshot(run, bytes) {
  const root = await realpath(run.cwd);
  const directory = path.join(root, "artifacts");
  await mkdir(directory, { recursive: true });
  const target = await realpath(directory);
  const relative = path.relative(root, target);
  if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative))
    throw new Error("截图保存目录必须位于工作区。");
  const file = path.join(target, `autoloop-screenshot-${randomUUID()}.jpg`);
  await writeFile(file, bytes, { flag: "wx", mode: 0o600 });
  return { file, text: `截图已保存到 ${file}` };
}

export async function invokeNodeTool(desk, capture, { runId, nodeId, tool }) {
  const [settings, run] = await Promise.all([desk.platform.read(), desk.platform.runRecord(runId)]);
  if (!toolEnabled(settings, tool)) throw new Error("该工具已停用或不可用。");
  const node = run.workflow?.nodes.find(entry => entry.id === nodeId && entry.type === "agent");
  if (run.status !== "running" || !node?.tools?.includes(tool) || !run.activeNodes?.includes(nodeId))
    throw new Error("当前节点没有这项工具的调用权限。");
  if (tool === "task_progress") return { text: progressLine({ run, number: run.originAutoloopRun ?? run.autoloopRun }) };
  const request = run.events?.find(event => typeof event.userRequest === "string")?.userRequest ?? run.input;
  return saveScreenshot(run, await approvedCapture(capture, String(request || "")));
}

export async function previewTool(desk, capture, id) {
  if (!toolEnabled(await desk.platform.read(), id)) throw new Error("请先开启工具。");
  if (id === "task_progress") return { text: await recentTaskProgress(desk) };
  return { image: (await capture.primary()).toString("base64") };
}

export async function startToolService(desk, capture) {
  const token = randomBytes(32).toString("hex");
  const file = path.join(desk.home, "desk", "tool-service.json");
  const server = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    if (req.method !== "POST" || req.url !== "/invoke" || req.headers.authorization !== `Bearer ${token}`) {
      res.statusCode = 403;
      res.end(JSON.stringify({ error: "请求没有工具调用权限。" }));
      return;
    }
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 4096) throw new Error("工具请求过大。");
        chunks.push(chunk);
      }
      const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      res.end(JSON.stringify(await invokeNodeTool(desk, capture, input)));
    } catch (error) {
      res.statusCode = 400;
      res.end(JSON.stringify({ error: error.message }));
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(temp, JSON.stringify({ port: server.address().port, token }), { flag: "wx", mode: 0o600 });
    await replaceFile(temp, file);
  } catch (error) {
    server.close();
    throw error;
  } finally {
    await unlink(temp).catch(() => {});
  }
  server.unref();
  return () => { server.close(); };
}
