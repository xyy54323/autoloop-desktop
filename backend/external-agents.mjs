import { existsSync, readFileSync } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { homedir } from "node:os";
import path from "node:path";
import { projectTool } from "./runtime-paths.mjs";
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

function expandPath(value, environment) {
  const vars = new Map(Object.entries(environment).map(([key, value]) => [key.toLowerCase(), value]));
  return String(value || "").replace(/%([^%]+)%/g, (all, key) => vars.get(key.toLowerCase()) || all).replace(/^"|"$/g, "");
}
async function registryPaths(environment) {
  if (process.platform !== "win32") return [];
  const program = path.join(environment.SystemRoot || "C:/Windows", "System32/reg.exe");
  const results = await Promise.allSettled(["HKCU\\Environment", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment"].map(key => exec(program, ["query", key, "/v", "Path"], { windowsHide: true, timeout: 2000, maxBuffer: 256000 })));
  return results.flatMap(result => result.status === "fulfilled" ? (result.value.stdout.match(/^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.+)$/im)?.[1] || "").split(";") : []).map(value => expandPath(value, environment));
}
function onPaths(name, directories) {
  const extensions = process.platform === "win32" ? [".exe", ".cmd", ".ps1", ""] : [""];
  return directories.flatMap(directory => extensions.map(extension => path.join(directory, name + extension))).filter(file => existsSync(file));
}
export async function inspectProgram(id, program, { node = "node", probe } = {}) {
  try {
    const normalized = program.replaceAll("\\", "/");
    if (id === "claude" && /\/AnthropicClaude\/(?:app-[^/]+\/)?claude\.exe$/i.test(normalized) || id === "codex" && /\/app\/codex\.exe$/i.test(normalized)) throw new Error("这是桌面启动器，请选择内置 CLI 或独立 CLI");
    const launch = resolveLaunch(program, node);
    const result = probe ? await probe(launch) : await exec(launch.executable, [...launch.args, "--version"], { windowsHide: true, timeout: 7000, maxBuffer: 1000000, env: { ...process.env, ...launch.env } });
    const version = (result.stdout || result.stderr || "").match(/\d+\.\d+\.\d+[^\s]*/)?.[0];
    if (!version) throw new Error("启动入口未返回可识别的版本");
    return { launch, callable: true, installed: true, version, error: "" };
  } catch (error) { return { launch: null, callable: false, installed: false, version: "", error: String(error.message).split("\n")[0].slice(0, 240) }; }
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

export async function detectAgents({ saved = [], node = "node", home = homedir(), environment = process.env, systemPaths = true, probe } = {}) {
  const local = environment.LOCALAPPDATA || path.join(home, "AppData/Local");
  const roaming = environment.APPDATA || path.join(home, "AppData/Roaming");
  const desktopClaude = await claudeDesktopPrograms(local, roaming);
  const harness = systemPaths && projectTool("APP/deepseek_harness");
  const directories = [...new Set([...(environment.PATH || environment.Path || "").split(path.delimiter), ...(systemPaths ? await registryPaths(environment) : []), path.join(home, ".local/bin"), path.join(home, ".bun/bin"), path.join(home, ".volta/bin"), path.join(home, ".cargo/bin"), path.join(roaming, "npm"), path.join(local, "pnpm"), ...(systemPaths ? [projectTool("env/npm-global")] : [])].filter(value => value?.trim()).map(value => expandPath(value, environment)))];
  const packages = systemPaths ? (await readdir(path.join(environment.ProgramFiles || "C:/Program Files", "WindowsApps")).catch(() => [])).map(name => path.join(environment.ProgramFiles || "C:/Program Files", "WindowsApps", name)) : [];
  const candidates = {
    claude: [...onPaths("claude", directories).map(program => ({ program, source: "cli" })), ...desktopClaude.map(program => ({ program, source: "desktop", sourceLabel: "Claude Desktop 内置" }))],
    codex: [...onPaths("codex", directories).map(program => ({ program, source: "cli" })), ...packages.filter(folder => path.basename(folder).startsWith("OpenAI.Codex_")).map(folder => ({ program: path.join(folder, "app/resources/codex.exe"), source: "desktop", sourceLabel: "Codex 桌面版内置" }))],
    dsh: [...onPaths("dsh", directories).map(program => ({ program, source: "cli" })), ...[...(harness ? [harness] : []), path.join(local, "Programs/deepseek_harness"), path.join(local, "Programs/DeepSeek Harness")].map(folder => ({ program: path.join(folder, "DeepSeek Harness.exe"), source: "desktop", sourceLabel: "Harness 桌面版内置" }))],
  };
  const evidence = Object.fromEntries(AGENT_CATALOG.map(agent => [agent.id, []]));
  async function addEvidence(id, kind, file, label) {
    const info = await stat(file).catch(() => null);
    if (info && !evidence[id].some(item => item.path === file)) evidence[id].push({ kind, path: file, label });
  }
  const configs = {
    claude: { dir: path.isAbsolute(environment.CLAUDE_CONFIG_DIR || "") ? environment.CLAUDE_CONFIG_DIR : path.join(home, ".claude"), files: ["settings.json"] },
    codex: { dir: path.isAbsolute(environment.CODEX_HOME || "") ? environment.CODEX_HOME : path.join(home, ".codex"), files: ["config.toml"] },
    dsh: { dir: path.isAbsolute(environment.DSH_HOME || "") ? environment.DSH_HOME : path.join(home, ".dsh"), files: ["config.yaml", "profiles"] },
  };
  const credentialOnly = new Set(["auth.json", ".credentials.json", ".credentials.yaml", ".env"]);
  for (const definition of AGENT_CATALOG) {
    const config = configs[definition.id];
    for (const name of config.files) await addEvidence(definition.id, "config", path.join(config.dir, name), "配置");
    const entries = await readdir(config.dir).catch(() => []);
    if (entries.some(name => !credentialOnly.has(name))) await addEvidence(definition.id, "directory", config.dir, "配置目录");
  }
  await addEvidence("claude", "desktop", path.join(local, "AnthropicClaude/claude.exe"), "Claude Desktop");
  for (const folder of packages) {
    if (/^(Claude_|AnthropicPBC\.Claude_|AnthropicClaude_)/i.test(path.basename(folder))) await addEvidence("claude", "desktop", folder, "Claude Desktop 安装包");
    if (path.basename(folder).startsWith("OpenAI.Codex_")) await addEvidence("codex", "desktop", folder, "Codex 桌面版");
  }
  for (const item of candidates.dsh.filter(item => item.source === "desktop")) await addEvidence("dsh", "desktop", item.program, "Harness 桌面版");
  for (const root of [path.join(home, ".vscode/extensions"), path.join(home, ".vscode-insiders/extensions"), ...(path.isAbsolute(environment.VSCODE_EXTENSIONS || "") ? [environment.VSCODE_EXTENSIONS] : [])]) {
    const entries = (await readdir(root, { withFileTypes: true }).catch(() => [])).filter(entry => entry.isDirectory()).sort((a, b) => b.name.localeCompare(a.name, "en", { numeric: true }));
    for (const entry of entries) {
      const id = entry.name.startsWith("anthropic.claude-code-") ? "claude" : entry.name.startsWith("openai.chatgpt-") ? "codex" : null;
      if (!id) continue;
      const folder = path.join(root, entry.name);
      await addEvidence(id, "extension", folder, "VS Code 扩展");
      const files = id === "claude" ? ["resources/native-binary/claude.exe"] : ["bin/windows-x86_64/codex.exe", "bin/windows-arm64/codex.exe"];
      candidates[id].push(...files.map(name => ({ program: path.join(folder, name), source: "extension", sourceLabel: "VS Code 扩展内置" })));
    }
  }
  return Promise.all(agentDefinitions(saved).map(async definition => {
    const previous = saved.find(agent => agent.id === definition.id) || {};
    const managed = ["desktop", "extension"].includes(previous.source);
    const savedProgram = previous.program
      ? [{ program: previous.program, source: previous.source || "cli", sourceLabel: previous.sourceLabel || "" }]
      : [];
    const options = managed ? [...candidates[definition.id], ...savedProgram] : [...savedProgram, ...candidates[definition.id]];
    const seen = new Set(); let selected = null, inspected = null, firstError = "";
    for (const item of options) {
      if (seen.has(item.program)) continue; seen.add(item.program);
      if (!(await stat(item.program).catch(() => null))?.isFile()) continue;
      await addEvidence(definition.id, "cli", item.program, item.sourceLabel || "命令行入口");
      const result = await inspectProgram(definition.id, item.program, { node, probe });
      if (result.callable) { selected = item; inspected = result; break; }
      firstError ||= result.error;
    }
    const ready = inspected || { launch: null, callable: false, installed: false, version: "", error: firstError || (evidence[definition.id].length ? "已发现安装或配置，尚未找到可调用的 CLI" : "") };
    return { ...definition, ...previous, enabled: Boolean(previous.enabled), access: previous.access || "read", timeout: previous.timeout || 30, model: previous.model || "", program: selected?.program || previous.program || "", ...ready, discovered: evidence[definition.id].length > 0, evidence: evidence[definition.id], source: selected?.source || previous.source || "", sourceLabel: selected?.sourceLabel || "", detectedAt: new Date().toISOString() };
  }));
}
