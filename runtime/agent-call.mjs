import { isConnectedAgent } from "../shared/agents.mjs";
import { replaceFile } from "../shared/atomic-file.mjs";
import { spawn, execFile } from "node:child_process";
import { readFile, writeFile, mkdir, unlink, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { pathToFileURL, fileURLToPath } from "node:url";
import path from "node:path";
import { randomUUID } from "node:crypto";

async function atomic(file, data) {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try { await writeFile(temporary, JSON.stringify(data), { mode: 0o600 }); await replaceFile(temporary, file); } finally { await unlink(temporary).catch(() => {}); }
}

export async function executeAgent(job) {
  const agent = job.agent;
  if (!isConnectedAgent(agent) || !agent.launch?.executable || !["dsh", "codex", "claude"].includes(agent.id)) throw new Error("外部 Agent 未接入或启动入口不可用");
  const adapter = (await import(pathToFileURL(path.join(job.core, "plugins", agent.id, "agent.ts")).href)).default;
  let previous;
  if (job.cacheFile) { try { previous = JSON.parse(await readFile(job.cacheFile, "utf8")); } catch {} }
  if (previous?.completed) return { ...previous.result, usage: {}, cached: true };
  const turn = { prompt: job.prompt, session: randomUUID(), resume: previous?.session || null, cwd: job.cwd, folder: job.cwd, contextFile: "", access: agent.access || "read", program: "__external_agent__", ...(agent.model && { model: agent.model }) };
  const native = adapter.command(turn);
  const args = [...agent.launch.args, ...native.slice(1)];
  const environment = { ...process.env }; delete environment.ELECTRON_RUN_AS_NODE;
  Object.assign(environment, agent.launch.env || {});
  let modelDirectory;
  try {
    if (agent.id === "dsh" && agent.model) {
      const separator = agent.model.indexOf("/");
      if (separator < 1 || separator === agent.model.length - 1 || agent.model.length > 200 || /[\x00-\x1f\x7f]/.test(agent.model)) throw new Error("Harness 模型需要包含提供方和模型名称，请重新选择");
      modelDirectory = await mkdtemp(path.join(tmpdir(), "autoloop-dsh-model-"));
      const patch = path.join(modelDirectory, "model.patch.json");
      await writeFile(patch, JSON.stringify([{ id: "agent-default-model", config: { provider: agent.model.slice(0, separator), model: agent.model.slice(separator + 1) } }]), { mode: 0o600 });
      args.splice(agent.launch.args.length + 1, 0, "--patch", patch);
    }
    return await new Promise((resolve, reject) => {
      const child = spawn(agent.launch.executable, args, { cwd: job.cwd, env: environment, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
      let stdout = "", stderr = "", reading = {}, pending = Promise.resolve(), timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        if (process.platform === "win32") execFile(path.join(process.env.SystemRoot || "C:/Windows", "System32/taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, () => {});
        else child.kill("SIGTERM");
      }, (agent.timeout || 30) * 60000);
      child.stdout.on("data", chunk => {
        stdout += chunk.toString();
        if (stdout.length > 20000000) { child.kill(); return; }
        try {
          const next = adapter.read(stdout, null, stderr);
          if (next.session && next.session !== reading.session && job.cacheFile) pending = pending.then(() => atomic(job.cacheFile, { session: next.session }));
          reading = { ...reading, ...next };
        } catch { /* A partial last event is read again with the next chunk. */ }
      });
      child.stderr.on("data", chunk => { stderr = (stderr + chunk.toString()).slice(-100000); });
      child.on("error", error => { clearTimeout(timer); reject(error); });
      child.on("close", async code => {
        clearTimeout(timer);
        try {
          if (timedOut) throw new Error("Agent 执行超时");
          const result = { ...reading, ...adapter.read(stdout, code, stderr) };
          if (result.error || code !== 0 || !result.text?.trim()) throw new Error(result.error || stderr.slice(-3000) || `Agent 退出码 ${code}`);
          const response = { text: result.text, session: result.session, usage: { ...(result.sessionUsage || {}), ...(result.usage || {}) } };
          await pending;
          if (job.cacheFile) await atomic(job.cacheFile, { session: result.session, completed: true, result: response });
          resolve(response);
        } catch (error) { reject(error); }
      });
    });
  } finally { if (modelDirectory) await rm(modelDirectory, { recursive: true, force: true }); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { let input = ""; for await (const chunk of process.stdin) input += chunk; console.log(JSON.stringify(await executeAgent(JSON.parse(input)))); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
