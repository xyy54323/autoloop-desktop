import { existsSync, readFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { homedir } from "node:os";
import path from "node:path";
const exec = promisify(execFile);
export const AGENT_CATALOG = [
  { id: "claude", name: "Claude Code", abbreviation: "C", description: "Anthropic 命令行 Agent" },
  { id: "codex", name: "Codex", abbreviation: "O", description: "OpenAI 命令行 Agent" },
  { id: "dsh", name: "DeepSeek Harness", abbreviation: "D", description: "DeepSeek 本机 Agent" },
];

export function resolveLaunch(program, node = "node") {
  const absolute = path.resolve(program);
  if (!existsSync(absolute)) throw new Error("启动文件不存在");
  if (/DeepSeek Harness\.exe$/i.test(absolute)) return { executable: absolute, args: ["--expose-internals", path.join(path.dirname(absolute), "resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js")], env: { ELECTRON_RUN_AS_NODE: "1" } };
  if (/\.cmd$/i.test(absolute)) {
    const source = readFileSync(absolute, "utf8");
    const entry = /"%(?:dp0%|~dp0)\\?([^"\r\n]+\.(?:[cm]?js|exe))"\s+%\*/i.exec(source);
    if (!entry) throw new Error("此 CMD 不是可识别的 CLI 入口，请选择实际的 EXE 或 JS 文件");
    const target = path.resolve(path.dirname(absolute), entry[1]);
    if (!existsSync(target)) throw new Error("CLI 入口指向的文件不存在");
    return /\.exe$/i.test(target) ? { executable: target, args: [] } : { executable: node, args: [target] };
  }
  if (/\.[cm]?js$/i.test(absolute)) return { executable: node, args: [absolute] };
  if (/\.ps1$/i.test(absolute)) return { executable: path.join(process.env.SystemRoot || "C:/Windows", "System32/WindowsPowerShell/v1.0/powershell.exe"), args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-File", absolute] };
  if (!/\.(exe|com)$/i.test(absolute) && process.platform === "win32") throw new Error("请选择 EXE、JS 或 CLI 的 CMD 文件");
  return { executable: absolute, args: [] };
}

function onPath(name, environment = process.env) {
  const extensions = process.platform === "win32" ? [".exe", ".cmd", ".ps1", ""] : [""];
  for (const dir of (environment.PATH || environment.Path || "").split(path.delimiter)) for (const extension of extensions) {
    if (!dir.trim()) continue;
    const file = path.join(dir.replace(/^"|"$/g, ""), name + extension);
    if (existsSync(file)) return file;
  }
  return null;
}

export async function detectAgents({ saved = [], node = "node", home = homedir() } = {}) {
  const local = process.env.LOCALAPPDATA || path.join(home, "AppData/Local");
  const bundledCodex = [];
  const windowsApps = "C:/Program Files/WindowsApps";
  for (const entry of await readdir(windowsApps).catch(() => [])) if (entry.startsWith("OpenAI.Codex_")) bundledCodex.push(path.join(windowsApps, entry, "app/resources/codex.exe"));
  const candidates = {
    codex: [onPath("codex"), "F:/env/npm-global/codex.cmd", ...bundledCodex],
    claude: [onPath("claude"), path.join(home, ".local/bin/claude.exe"), "F:/env/npm-global/claude.cmd", path.join(local, "Claude/claude.exe")],
    dsh: [onPath("dsh"), "F:/env/npm-global/dsh.cmd"],
  };
  return Promise.all(AGENT_CATALOG.map(async definition => {
    const previous = saved.find(agent => agent.id === definition.id) || {};
    let program = previous.program && existsSync(previous.program) ? previous.program : candidates[definition.id].find(file => file && existsSync(file));
    let launch = null;
    let error = "";
    if (program) { try {
      launch = definition.id === "dsh" && /DeepSeek Harness\.exe$/i.test(program)
        ? { executable: program, args: ["--expose-internals", path.join(path.dirname(program), "resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js")], env: { ELECTRON_RUN_AS_NODE: "1" } }
        : resolveLaunch(program, node);
    } catch (failure) { error = failure.message; } }
    if (definition.id === "dsh" && !launch) {
      for (const folder of ["F:/APP/deepseek_harness", path.join(local, "Programs/deepseek_harness"), path.join(local, "Programs/DeepSeek Harness")]) {
        const executable = path.join(folder, "DeepSeek Harness.exe");
        if (!existsSync(executable)) continue;
        program = executable;
        launch = { executable, args: ["--expose-internals", path.join(folder, "resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js")], env: { ELECTRON_RUN_AS_NODE: "1" } };
        error = ""; break;
      }
    }
    let version = previous.version || "";
    if (launch) {
      try {
        const result = await exec(launch.executable, [...launch.args, "--version"], { windowsHide: true, timeout: 7000, maxBuffer: 1000000, env: { ...process.env, ...launch.env } });
        version = (result.stdout || result.stderr).match(/\d+\.\d+\.\d+[^\s]*/)?.[0] || "已检测";
      } catch (failure) { error = String(failure.message).split("\n")[0].slice(0, 240); }
    }
    return { ...definition, enabled: Boolean(previous.enabled), access: previous.access || "read", timeout: previous.timeout || 30, model: previous.model || "", ...previous, program: program || "", launch, installed: Boolean(launch), version, error, detectedAt: new Date().toISOString() };
  }));
}
