import { execFile, spawn } from "node:child_process";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const exec = promisify(execFile);
const loopback = /^(?:127\.0\.0\.1|localhost|\[::1\]):\d+$/i;

async function availablePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return String(port);
}

export async function startInstalledRuntime(desk, previousHome) {
  const cli = path.join(desk.root, "bin", "agent-autoloop.ts");
  const revision = path.join(desk.root, "autoloop-commit.txt");
  const env = { ...process.env, AGENT_AUTOLOOP_HOME: desk.home };
  delete env.AGENT_AUTOLOOP_RULES;
  delete env.ELECTRON_RUN_AS_NODE;
  const commit = await readFile(revision, "utf8").catch(() => "");
  if (commit) env.AGENT_AUTOLOOP_COMMIT = commit.trim();
  const configFile = path.join(desk.home, "config.json");
  let config;
  try {
    config = JSON.parse(await readFile(configFile, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    await mkdir(desk.home, { recursive: true, mode: 0o700 });
    const initial = { sources: { local: { name: "本机" } }, agents: {}, channels: {}, rules: [], elsewhere: [] };
    await writeFile(path.join(desk.home, "rules.json"), JSON.stringify(initial, null, 2) + "\n", { flag: "wx", mode: 0o600 })
      .catch(error => { if (error.code !== "EEXIST") throw error; });
    await exec(desk.node, [cli, "init", "--command", `"${desk.node}" --version`, "--no-service", "--port", await availablePort()],
      { env, windowsHide: true, timeout: 20000 });
    config = JSON.parse(await readFile(configFile, "utf8"));
  }
  if (!loopback.test(config.hub?.listen || "")) return;
  await desk.platform.relocateBridge(previousHome);
  const responds = () => desk.request("/v1/state").then(() => true, () => false);
  const ready = async () => {
    try {
      const pid = Number(await readFile(path.join(desk.home, "up.pid"), "utf8"));
      if (!Number.isSafeInteger(pid) || pid <= 0) return false;
      process.kill(pid, 0);
    } catch { return false; }
    return responds();
  };
  if (!await ready()) {
    if (await responds()) throw new Error("该端口上仍在运行旧调度服务。请停止旧服务后重试。");
    const logs = path.join(desk.home, "logs");
    await mkdir(logs, { recursive: true, mode: 0o700 });
    const output = await open(path.join(logs, "desktop-scheduler.log"), "a", 0o600);
    let child;
    try {
      child = spawn(desk.node, [cli, "up"], { cwd: desk.root, env, windowsHide: true, detached: true, stdio: ["ignore", output.fd, output.fd] });
      await new Promise((resolve, reject) => {
        child.once("spawn", resolve);
        child.once("error", reject);
      });
      child.unref();
    } finally {
      await output.close();
    }
    for (let attempt = 0; attempt < 35; attempt++) {
      if (await ready()) break;
      if (attempt === 34) throw new Error("本机调度服务未能启动，请检查数据目录的 logs/desktop-scheduler.log。");
      await delay(250);
    }
  }
}
