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

export async function claudeDesktopPrograms(local, roaming) {
  const roots = [...new Set([local, roaming].flatMap(folder => ["Claude-3p", "Claude", "AnthropicClaude"].map(name => path.join(folder, name, "claude-code"))))];
  const found = [];
  for (const root of roots) {
    const versions = (await readdir(root, { withFileTypes: true }).catch(() => [])).filter(entry => entry.isDirectory() && /^\d+\.\d+\.\d+(?:[-+].*)?$/.test(entry.name)).sort((a, b) => b.name.localeCompare(a.name, "en", { numeric: true }));
    for (const version of versions.slice(0, 30)) {
      const directory = path.join(root, version.name);
      const children = (await readdir(directory, { withFileTypes: true }).catch(() => [])).filter(entry => entry.isDirectory()).slice(0, 30);
      for (const folder of [directory, ...children.map(entry => path.join(directory, entry.name))]) {
        const program = path.join(folder, "claude.exe");
        if (existsSync(program)) found.push({ program, version: version.name });
      }
    }
  }
  return found.sort((a, b) => b.version.localeCompare(a.version, "en", { numeric: true })).map(entry => entry.program);
}

export function agentDefinitions(saved = []) {
  const ids = [...new Set([...saved.map(agent => agent.id), ...AGENT_CATALOG.map(agent => agent.id)])];
  return ids.map(id => AGENT_CATALOG.find(agent => agent.id === id)).filter(Boolean);
}

export async function detectAgents({ saved = [], node = "node", home = homedir() } = {}) {
  const local = process.env.LOCALAPPDATA || path.join(home, "AppData/Local");
  const roaming = process.env.APPDATA || path.join(home, "AppData/Roaming");
  const desktopClaude = await claudeDesktopPrograms(local, roaming);
  const bundledCodex = [];
  const windowsApps = "C:/Program Files/WindowsApps";
  for (const entry of await readdir(windowsApps).catch(() => [])) if (entry.startsWith("OpenAI.Codex_")) bundledCodex.push(path.join(windowsApps, entry, "app/resources/codex.exe"));
  const candidates = {
    codex: [onPath("codex"), "F:/env/npm-global/codex.cmd", ...bundledCodex],
    claude: [onPath("claude"), path.join(home, ".local/bin/claude.exe"), "F:/env/npm-global/claude.cmd", ...desktopClaude],
    dsh: [onPath("dsh"), "F:/env/npm-global/dsh.cmd"],
  };
  return Promise.all(agentDefinitions(saved).map(async definition => {
    const previous = saved.find(agent => agent.id === definition.id) || {};
    const desktopManaged = definition.id === "claude" && (previous.source === "desktop" || desktopClaude.includes(previous.program));
    let program = !desktopManaged && previous.program && existsSync(previous.program) ? previous.program : candidates[definition.id].find(file => file && existsSync(file));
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
    let version = "";
    if (launch) {
      try {
        const result = await exec(launch.executable, [...launch.args, "--version"], { windowsHide: true, timeout: 7000, maxBuffer: 1000000, env: { ...process.env, ...launch.env } });
        version = (result.stdout || result.stderr).match(/\d+\.\d+\.\d+[^\s]*/)?.[0] || "已检测";
      } catch (failure) { error = String(failure.message).split("\n")[0].slice(0, 240); }
    }
    const source = definition.id === "claude" && desktopClaude.includes(program) ? "desktop" : "cli";
    return { ...definition, enabled: Boolean(previous.enabled), access: previous.access || "read", timeout: previous.timeout || 30, model: previous.model || "", ...previous, program: program || "", launch, installed: Boolean(launch && !error), version, error, source, sourceLabel: source === "desktop" ? "Claude Desktop 内置" : "", detectedAt: new Date().toISOString() };
  }));
}
