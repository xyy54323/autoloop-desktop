import assert from "node:assert/strict";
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
  "resources/app/dist/index.html",
  "resources/app/shared/agent-failure.mjs",
  "resources/app/scripts/paper-research/install.mjs",
  "resources/app/runtime/workflow_runtime.py",
  "resources/app/node_modules/@larksuiteoapi/node-sdk/package.json",
  "resources/core/package.json",
  "resources/core/autoloop-commit.txt",
  "resources/node/node.exe",
  "resources/python/python.exe",
  "resources/python/Lib/site-packages/langgraph/__init__.py",
];

for (const relative of required) {
  await access(path.join(install, relative));
}

const coreCommit = (await readFile(path.join(install, "resources", "core", "autoloop-commit.txt"), "utf8")).trim();
assert.match(coreCommit, /^[0-9a-f]{40}$/);
const pythonPath = await readFile(path.join(install, "resources", "python", "python313._pth"), "utf8");
assert.match(pythonPath, /Lib\/site-packages/);

console.log(`Verified Autoloop ${packageInfo.version} Windows package`);
