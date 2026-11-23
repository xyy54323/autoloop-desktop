import { isConnectedAgent } from "../shared/agents.mjs";
import { replaceFile } from "../shared/atomic-file.mjs";
import { spawn, execFile } from "node:child_process";
import { appendFile, readFile, writeFile, mkdir, unlink, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { pathToFileURL, fileURLToPath } from "node:url";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const TRACE_LIMIT = 16 * 1024 * 1024;

function traceWriter(job, agent) {
  if (!job.traceFile) return { event() {}, status() {}, flush() {} };
  let queue = Promise.resolve(), bytes = null, stopped = false;
  const write = record => {
    if (stopped) return queue;
    const { form, ...payload } = record;
    const line = JSON.stringify({
      type: form === "status" ? "agent_status" : "agent_event",
      at: new Date().toISOString(),
      agent: agent.id,
      trace: job.traceId || job.nodeId || "",
      ...payload,
    }) + "\n";
    const length = Buffer.byteLength(line);
    queue = queue.then(async () => {
      if (bytes === null) bytes = (await stat(job.traceFile).catch(() => null))?.size || 0;
      if (bytes + length > TRACE_LIMIT) {
        if (!stopped) {
          stopped = true;
          await appendFile(job.traceFile, JSON.stringify({
            type: "agent_status", at: new Date().toISOString(), agent: agent.id,
            trace: job.traceId || job.nodeId || "", status: "truncated",
            message: `过程记录超过 ${Math.round(TRACE_LIMIT / 1024 / 1024)} MB，后续事件未保存`,
          }) + "\n", { encoding: "utf8", mode: 0o600 });
        }
        return;
      }
      await mkdir(path.dirname(job.traceFile), { recursive: true });
      await appendFile(job.traceFile, line, { encoding: "utf8", mode: 0o600 });
      bytes += length;
    }).catch(() => {});
    return queue;
  };
  return {
    event(event) { return write({ form: "event", event }); },
    status(status, message = "") { return write({ form: "status", status, message }); },
    flush() { return queue; },
  };
}

async function atomic(file, data) {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try { await writeFile(temporary, JSON.stringify(data), { mode: 0o600 }); await replaceFile(temporary, file); } finally { await unlink(temporary).catch(() => {}); }
}

async function updateSession({ file, key, previousSession, runLocal }, saved) {
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const database = new DatabaseSync(file, { timeout: 5000 });
  try {
    database.exec("CREATE TABLE IF NOT EXISTS sessions (scope TEXT PRIMARY KEY, session TEXT NOT NULL, cost REAL)");
    if (saved) {
      const sql = runLocal
        ? "INSERT INTO sessions VALUES (?, ?, ?) ON CONFLICT(scope) DO UPDATE SET cost = excluded.cost WHERE session = excluded.session"
        : "INSERT OR REPLACE INTO sessions VALUES (?, ?, ?)";
      if (!database.prepare(sql).run(key, saved.session, saved.cost ?? null).changes)
        throw new Error("Agent 返回了不同的运行内会话");
      return;
    }
    if (runLocal) return database.prepare("SELECT session, cost FROM sessions WHERE scope = ?").get(key);
    // An empty row records that the old session has been claimed, including during a parallel call.
    database.exec("BEGIN IMMEDIATE");
    const retained = database.prepare("SELECT session, cost FROM sessions WHERE scope = ?").get(key);
    database.prepare("INSERT OR REPLACE INTO sessions VALUES (?, '', NULL)").run(key);
    database.exec("COMMIT");
    return retained ?? { session: previousSession };
  } finally { database.close(); }
}

export async function executeAgent(job) {
  const agent = job.agent;
  if (!isConnectedAgent(agent) || !agent.launch?.executable || !["dsh", "codex", "claude"].includes(agent.id)) throw new Error("外部 Agent 未接入或启动入口不可用");
  const trace = traceWriter(job, agent);
  const adapter = (await import(pathToFileURL(path.join(job.core, "plugins", agent.id, "agent.ts")).href)).default;
  let previous;
  if (job.cacheFile) { try { previous = JSON.parse(await readFile(job.cacheFile, "utf8")); } catch {} }
  if (previous?.completed) {
    await trace.status("cached", "复用上一次已完成的结果，没有再次调用模型");
    return { ...previous.result, usage: {}, cached: true };
  }
  if (!previous && job.sessionStore) {
    const retained = await updateSession(job.sessionStore);
    if (retained?.session) {
      previous = { session: retained.session, baseline: retained };
      await atomic(job.cacheFile, previous);
    }
  }
  const baseline = previous?.baseline;
  const turn = { prompt: job.prompt, session: randomUUID(), resume: previous?.session || null, cwd: job.cwd, folder: job.cwd, contextFile: "", access: agent.access || "read", program: "__external_agent__", ...(agent.model && { model: agent.model }) };
  const native = adapter.command(turn);
  // Codex accepts "-" in place of its final prompt argument for both exec and exec resume.
  const stdinPrompt = agent.id === "codex" ? native.pop() : undefined;
  if (stdinPrompt !== undefined) native.push("-");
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
    await trace.status("started", `启动 ${agent.name || agent.id}`);
    return await new Promise((resolve, reject) => {
      const child = spawn(agent.launch.executable, args, {
        cwd: job.cwd, env: environment, stdio: [stdinPrompt === undefined ? "ignore" : "pipe", "pipe", "pipe"], windowsHide: true,
      });
      child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
      let stdout = "", stderr = "", reading = {}, pending = Promise.resolve(), timedOut = false, cacheError, inputError, traceBuffer = "";
      const timer = setTimeout(() => {
        timedOut = true;
        void trace.status("failed", "Agent 执行超时");
        if (process.platform === "win32") execFile(path.join(process.env.SystemRoot || "C:/Windows", "System32/taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, () => {});
        else child.kill("SIGTERM");
      }, (agent.timeout || 30) * 60000);
      child.stdout.on("data", chunk => {
        const text = chunk.toString();
        stdout += text;
        if (stdout.length > 20000000) { child.kill(); return; }
        traceBuffer += text;
        const lines = traceBuffer.split(/\r?\n/);
        traceBuffer = lines.pop() || "";
        for (const line of lines) {
          if (!line.trim()) continue;
          try {
            const event = JSON.parse(line);
            if (event && typeof event === "object" && !Array.isArray(event)) void trace.event(event);
            else void trace.event({ type: "stdout", text: line.slice(0, 100000) });
          } catch {
            void trace.event({ type: "stdout", text: line.slice(0, 100000) });
          }
        }
        try {
          const next = adapter.read(stdout, null, stderr);
          if (next.session && next.session !== reading.session && job.cacheFile) {
            pending = pending.then(async () => {
              if (job.sessionStore?.runLocal) {
                if (turn.resume && next.session !== turn.resume) throw new Error("Agent 未续接原运行内会话");
                await updateSession(job.sessionStore, { session: next.session, cost: baseline?.cost });
              }
              await atomic(job.cacheFile, { session: next.session, baseline });
            }).catch(error => { cacheError = error; });
          }
          reading = { ...reading, ...next };
        } catch { /* A partial last event is read again with the next chunk. */ }
      });
      child.stderr.on("data", chunk => {
        const text = chunk.toString();
        stderr = (stderr + text).slice(-100000);
        void trace.event({ type: "stderr", text: text.slice(0, 20000) });
      });
      child.on("error", error => {
        clearTimeout(timer);
        void trace.status("failed", error.message);
        reject(error);
      });
      child.on("close", async code => {
        clearTimeout(timer);
        try {
          await pending;
          if (traceBuffer.trim()) {
            try {
              const event = JSON.parse(traceBuffer);
              if (event && typeof event === "object" && !Array.isArray(event)) await trace.event(event);
            } catch {
              await trace.event({ type: "stdout", text: traceBuffer.slice(0, 100000) });
            }
            traceBuffer = "";
          }
          if (cacheError) throw cacheError;
          if (timedOut) throw new Error("Agent 执行超时");
          const result = { ...reading, ...adapter.read(stdout, code, stderr) };
          if (result.error || code !== 0 || !result.text?.trim()) throw new Error(result.error || stderr.slice(-3000) || `Agent 退出码 ${code}`);
          if (inputError) throw inputError;
          if (job.sessionStore?.runLocal && (!result.session || (turn.resume && result.session !== turn.resume)))
            throw new Error("Agent 未返回当前运行内会话");
          const response = { text: result.text, session: result.session, usage: { ...(result.sessionUsage || {}), ...(result.usage || {}) } };
          const cost = result.sessionUsage?.cost;
          if (typeof cost === "number" && typeof baseline?.cost === "number" && baseline.session === result.session) {
            response.usage.cost = Math.max(0, cost - baseline.cost);
          }
          if (job.cacheFile) await atomic(job.cacheFile, { session: result.session, completed: true, result: response });
          if (job.sessionStore && result.session) await updateSession(job.sessionStore, { session: result.session, cost });
          await trace.status("completed", "Agent 调用完成");
          resolve(response);
        } catch (error) {
          await trace.status("failed", error.message);
          reject(error);
        } finally {
          await trace.flush();
        }
      });
      if (child.stdin) {
        child.stdin.on("error", error => { inputError = error; });
        child.stdin.end(stdinPrompt, "utf8");
      }
    });
  } finally { if (modelDirectory) await rm(modelDirectory, { recursive: true, force: true }); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { let input = ""; for await (const chunk of process.stdin) input += chunk; console.log(JSON.stringify(await executeAgent(JSON.parse(input)))); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
