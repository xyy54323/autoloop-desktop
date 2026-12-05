import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { access, readFile } from "node:fs/promises";
import path from "node:path";

const install = process.argv[2] ? path.resolve(process.argv[2]) : "";
if (!install) throw new Error("请提供安装后的 Autoloop 目录。");

const app = path.join(install, "resources", "app");
const packageInfo = JSON.parse(await readFile(path.join(app, "package.json"), "utf8"));
const expectedVersion = process.env.AUTOLOOP_EXPECTED_VERSION;
if (expectedVersion) assert.equal(packageInfo.version, expectedVersion, "安装包版本与 package.json 不一致");

const required = [
  "Autoloop.exe",
  "resources/app/backend/service.mjs",
  "resources/app/backend/feishu-attachments.mjs",
  "resources/app/dist/index.html",
  "resources/app/electron/autoloop.ico",
  "resources/app/shared/agent-failure.mjs",
  "resources/app/LICENSE",
  "resources/app/backend/builtin-workflows.mjs",
  "resources/app/runtime/workflow_runtime.py",
  "resources/app/node_modules/@larksuiteoapi/node-sdk/package.json",
  "resources/core/package.json",
  "resources/core/autoloop-commit.txt",
  "resources/node/node.exe",
  "resources/python/python.exe",
  "resources/python/Lib/site-packages/langgraph/graph/__init__.py",
];

for (const relative of required) {
  await access(path.join(install, relative));
}
await assert.rejects(access(path.join(app, "scripts", "paper-research")));
const firstRun = JSON.parse(await readFile(path.join(install, "Data", "desk", "platform.json"), "utf8"));
assert.deepEqual(firstRun.workflows.map(workflow => workflow.draft.name), ["基础开发", "天气查询"]);

const coreCommit = (await readFile(path.join(install, "resources", "core", "autoloop-commit.txt"), "utf8")).trim();
assert.match(coreCommit, /^[0-9a-f]{40}$/);
const pythonPath = await readFile(path.join(install, "resources", "python", "python313._pth"), "utf8");
assert.match(pythonPath, /Lib\/site-packages/);

const python = spawnSync(
  path.join(install, "resources", "python", "python.exe"),
  ["-c", "import workflow_runtime; from langgraph.graph import StateGraph; from langgraph.checkpoint.sqlite import SqliteSaver"],
  { cwd: install, encoding: "utf8" },
);
if (python.status !== 0) {
  process.stderr.write(python.stdout ?? "");
  process.stderr.write(python.stderr ?? "");
  throw new Error("安装后的自带 Python 无法加载工作流运行库。");
}

console.log(`Verified Autoloop ${packageInfo.version} Windows package`);
