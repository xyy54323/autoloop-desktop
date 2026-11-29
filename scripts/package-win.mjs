import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, copyFile, link, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { pruneInstallerHistory } from "./installer-retention.mjs";

const root = path.resolve(import.meta.dirname, "..");
const output = path.join(root, "artifacts", "installer");
const git = process.env.AUTOLOOP_PACKAGE_GIT || "git";
const externalCore = process.env.AUTOLOOP_PACKAGE_CORE;
const python = process.env.AUTOLOOP_PACKAGE_PYTHON;
const uv = process.env.AUTOLOOP_PACKAGE_UV || "uv";
const iscc = process.env.AUTOLOOP_PACKAGE_ISCC || "ISCC.exe";
const coreCommit = "bb0940270fcae0d816cb4182d83a74b95a96b6a9";
const { version } = JSON.parse(await readFile(path.join(root, "package.json")));

if (process.platform !== "win32" || process.arch !== "x64" || Number(process.versions.node.split(".")[0]) < 24)
  throw new Error("打包需要 Windows x64 与 Node.js 24 或更新版本。");
if (!process.env.npm_execpath) throw new Error("请通过 npm run package:win 运行打包。");
if (!python || !existsSync(python))
  throw new Error("请将 AUTOLOOP_PACKAGE_PYTHON 指向解压后的 Windows x64 嵌入式 Python 3.13 目录。");

async function run(program, args, cwd = root, env = process.env) {
  await new Promise((resolve, reject) => {
    const child = spawn(program, args, { cwd, env, stdio: "inherit", windowsHide: true });
    child.once("error", reject);
    child.once("exit", (code, signal) => code === 0 ? resolve() : reject(new Error(`${path.basename(program)} 构建失败（${code ?? signal}）`)));
  });
}

await mkdir(output, { recursive: true });
await run(process.execPath, [process.env.npm_execpath, "exec", "--no", "--", "install-electron"]);
const stage = await mkdtemp(path.join(output, "build-"));
const payload = path.join(stage, "payload");
const electron = path.join(root, "node_modules", "electron", "dist");
const app = path.join(payload, "resources", "app");
const coreOut = path.join(payload, "resources", "core");
const nodeOut = path.join(payload, "resources", "node");
const pythonOut = path.join(payload, "resources", "python");

try {
  await run(process.execPath, ["scripts/build.mjs"]);
  await cp(electron, payload, {
    recursive: true,
    filter: src => !["default_app.asar", "electron.zip"].includes(path.basename(src)),
  });
  await rename(path.join(payload, "electron.exe"), path.join(payload, "Autoloop.exe"));
  await Promise.all([app, coreOut, nodeOut, pythonOut].map(dir => mkdir(dir, { recursive: true })));
  await Promise.all(["LICENSE", "package.json", "package-lock.json", "dist", "electron", "backend", "shared", "runtime"].map(entry =>
    cp(path.join(root, entry), path.join(app, entry), {
      recursive: true,
      filter: src => !["__pycache__", ".pytest_cache"].includes(path.basename(src)),
    })));
  await copyFile(process.execPath, path.join(nodeOut, "node.exe"));
  await copyFile(path.join(path.dirname(process.execPath), "LICENSE"), path.join(nodeOut, "LICENSE"));

  const coreArchive = path.join(stage, "core.tar");
  await run(git, ["archive", "--format=tar", `--output=${coreArchive}`, externalCore ? coreCommit : "HEAD:core",
    "bin", "cli", "host", "kernel", "plugins", "protocol", "worker", "package.json", "LICENSE"], externalCore || root);
  await run("tar.exe", ["-xf", coreArchive, "-C", coreOut]);
  // An external upstream checkout also needs the desktop rule schema.
  if (externalCore) {
    for (const file of ["kernel/rules.ts", "protocol/rules.ts"])
      await copyFile(path.join(root, "core", file), path.join(coreOut, file));
  }
  await writeFile(path.join(coreOut, "autoloop-commit.txt"), coreCommit);

  const pythonFiles = (await readdir(python)).filter(name =>
    /^(?:[^.]+\.(?:exe|dll|pyd|cat)|python313\.zip|LICENSE\.txt)$/i.test(name));
  await Promise.all(pythonFiles.map(name => copyFile(path.join(python, name), path.join(pythonOut, name))));
  await writeFile(path.join(pythonOut, "python313._pth"), "python313.zip\r\n.\r\nLib/site-packages\r\n../app/runtime\r\nimport site\r\n");
  const npmEnvironment = Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => !/^npm_config_(allow_scripts|python|store[-_]dir)$/i.test(name)));
  await Promise.all([
    run(process.execPath, [process.env.npm_execpath, "ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], app, npmEnvironment),
    run(uv, ["pip", "install", "--link-mode", "copy", "--python", path.join(pythonOut, "python.exe"),
      "--target", path.join(pythonOut, "Lib", "site-packages"), "-r", path.join(root, "runtime", "requirements.txt")]),
  ]);
  await run(path.join(pythonOut, "python.exe"), ["-c", "import workflow_runtime; from langgraph.graph import StateGraph; from langgraph.checkpoint.sqlite import SqliteSaver"]);
  const cleanInstall = path.join(stage, "clean-install");
  await mkdir(cleanInstall);
  await symlink(path.join(payload, "resources"), path.join(cleanInstall, "resources"), "junction");
  await link(path.join(payload, "Autoloop.exe"), path.join(cleanInstall, "Autoloop.exe"));
  await run(path.join(nodeOut, "node.exe"), [path.join(app, "backend", "install-data.mjs"), "prepare", cleanInstall, "", ""]);
  await run(process.execPath, ["scripts/verify-win-package.mjs", cleanInstall]);
  await run(iscc, ["/Q", `/DPayloadDir=${payload}`, `/DAppVersion=${version}`, `/O${output}`, path.join(root, "installer", "autoloop.iss")]);
  const installer = `Autoloop-Setup-${version}-x64.exe`;
  await pruneInstallerHistory(output, installer);
  console.log(path.join(output, installer));
} finally {
  const checkedInstall = path.join(stage, "clean-install", "resources");
  if (existsSync(checkedInstall)) await rm(checkedInstall);
  const buildDirectory = await realpath(stage);
  if (path.dirname(buildDirectory) !== await realpath(output)) throw new Error("临时构建目录不在打包目录内。");
  await rm(buildDirectory, { recursive: true, maxRetries: 5, retryDelay: 100 });
}
