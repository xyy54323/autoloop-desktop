import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtemp,
  writeFile,
  readFile,
  mkdir,
  readdir,
  rm,
  utimes,
} from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { existsSync } from "node:fs";
import { DeskService } from "../backend/service.mjs";
import { backupConfiguration } from "../backend/config-backups.mjs";
import { createWorkflow } from "../shared/workflows.mjs";
import { feishuSource, feishuWorkspaceEvent } from "../shared/feishu.mjs";

const core = process.env.AUTOLOOP_DESK_CORE || path.resolve(import.meta.dirname, "../core");

// Protect saved rules from concurrent edits, broken drafts, and destructive operations on live work.
async function fixture(t, options = {}) {
  const home = await mkdtemp(path.join(tmpdir(), "autoloop-desk-test-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const rules = {
    timezone: "Asia/Shanghai",
    askFirst: ["删数据"],
    sources: { local: { name: "本机" } },
    channels: {},
    agents: {
      dsh: {
        name: "DeepSeek Harness",
        worker: "test-worker",
        use: "dsh",
        program: "C:/trusted/harness.cmd",
        access: "read",
        timeout: 30,
      },
    },
    rules: [],
  };
  await writeFile(path.join(home, "rules.json"), JSON.stringify(rules));
  await writeFile(
    path.join(home, "config.json"),
    JSON.stringify({
      url: "http://127.0.0.1:3350",
      owner: "test-owner-secret",
    }),
  );
  const state = { seq: 1, runs: [], cards: [], lines: [] };
  const calls = [];
  const service = new DeskService({
    home,
    validate: async () => {},
    fetch: async (url, init) => {
      calls.push({ url: url.toString(), init });
      return { ok: true, json: async () => state };
    },
    ...options,
  });
  const input = async (extra = {}) => ({
    revision: (await service.configuration()).revision,
    name: "整理笔记",
    agent: "dsh",
    cwd: home,
    prompt: "读取笔记并总结。",
    schedule: "manual",
    ...extra,
  });
  return { home, rules, service, state, calls, input };
}

test("workspace management lists the existing Feishu registrations and resolves folder references", async t => {
  const { home, rules, service } = await fixture(t);
  const feishu = path.join(home, "feishu");
  const local = path.join(home, "local");
  await Promise.all([mkdir(feishu), mkdir(local)]);
  const feishuId = "12345678-1234-4321-1234-123456789abc";
  rules.rules.push(
    { name: "原任务", displayName: "本机任务", cwd: local },
    { name: "飞书 · 远程工作区", cwd: feishu, when: { source: feishuSource, types: [feishuWorkspaceEvent(feishuId)] } },
  );
  const rulesPath = path.join(home, "rules.json");
  const source = JSON.stringify(rules);
  await writeFile(rulesPath, source);
  const draft = { ...createWorkflow("", "code"), name: "本机工作流", cwd: local };
  await service.platform.update(null, data => {
    data.workflows.push({ id: draft.id, draft, published: { ...draft, cwd: feishu } });
  });

  const catalog = await service.listWorkspaces();
  assert.deepEqual(catalog.workspaces.map(({ id, feishu, references }) => [id, feishu, references.map(ref => ref.name)]), [
    [feishuId, true, ["本机工作流"]],
  ]);
  assert.deepEqual(catalog.candidates.map(item => item.references.map(ref => ref.name)), [["本机任务", "本机工作流"]]);
  await assert.rejects(service.saveLocalWorkspace({ name: "重复", cwd: feishu, revision: catalog.revision }), /已登记/);
  const registered = await service.saveLocalWorkspace({ name: "本机项目", cwd: local, revision: catalog.revision });
  const entry = registered.workspaces.find(item => !item.feishu);
  assert.equal(registered.candidates.length, 0);
  assert.equal(await service.workspaceFolder(entry), local);
  await assert.rejects(service.removeLocalWorkspace({ id: entry.id, revision: catalog.revision }), /设置已更新/);
  const renamed = await service.saveLocalWorkspace({ ...entry, name: "新名称", revision: registered.revision });
  assert.equal(renamed.workspaces.find(item => item.id === entry.id).name, "新名称");
  await writeFile(path.join(local, "project.txt"), "existing project file");
  const removed = await service.removeLocalWorkspace({ id: entry.id, revision: renamed.revision });
  assert.equal(removed.workspaces.length, 1);
  assert.equal(removed.candidates[0].cwd, local);
  assert.equal(await readFile(path.join(local, "project.txt"), "utf8"), "existing project file");
  assert.equal(await readFile(rulesPath, "utf8"), source);
});

test("saving a task preserves settings, backs up old rules, and never returns the owner credential", async (t) => {
  const f = await fixture(t);
  const saved = await f.service.saveTask(await f.input());
  assert.equal(saved.tasks[0].prompt, "读取笔记并总结。");
  const stored = (await f.service.configuration()).rules;
  assert.deepEqual(stored.askFirst, ["删数据"]);
  assert.equal(stored.agents.dsh.program, "C:/trusted/harness.cmd");
  assert.equal((await readdir(path.join(f.home, "backups/desk/rolling"))).length, 1);
  assert(!JSON.stringify(saved).includes("test-owner-secret"));
  assert.equal(
    f.calls[0].init.headers.Authorization,
    "Bearer test-owner-secret",
  );
});

test("renaming a task preserves its scheduler key and allows reuse of the old title", async t => {
  const f = await fixture(t);
  const saved = await f.service.saveTask(await f.input());
  const key = saved.tasks[0].name;
  const before = (await f.service.configuration()).rules.rules[0];
  const renamed = await f.service.saveTask({ revision: saved.revision, originalName: key, name: "文献研究", renameOnly: true });
  assert.deepEqual((await f.service.configuration()).rules.rules[0], { ...before, displayName: "文献研究" });
  assert.equal(renamed.tasks[0].name, key);
  const reused = await f.service.saveTask(await f.input());
  assert.equal(reused.tasks[1].displayName, key);
  assert.notEqual(reused.tasks[1].name, key);
  await assert.rejects(f.service.saveTask(await f.input({ originalName: reused.tasks[1].name, name: "文献研究" })), /已存在/);
  await assert.rejects(f.service.saveTask(await f.input({ originalName: key, name: " " })), /不能为空/);
  const edited = await f.service.saveTask(await f.input({ originalName: key, name: "研究进展", prompt: "编辑任务内容" }));
  assert.equal(edited.tasks[0].name, key);
  assert.equal(edited.tasks[0].displayName, "研究进展");
  assert.equal(edited.tasks[0].prompt, "编辑任务内容");
  assert.deepEqual(edited.tasks[0].when, before.when);
});

test("unchanged platform updates do not create repeated files or backups during automatic detection", async t => {
  const f = await fixture(t);
  const first = await f.service.platform.update(null, () => {});
  const file = path.join(f.home, "desk/platform.json");
  const original = await readFile(file, "utf8");
  const second = await f.service.platform.update(first.revision, () => {});
  assert.equal(second.revision, first.revision);
  assert.equal(await readFile(file, "utf8"), original);
  assert.deepEqual(await readdir(path.join(f.home, "desk/backups")).catch(() => []), []);
});

test("configuration backups replace only the oldest rolling copy", async t => {
  const { home } = await fixture(t);
  const root = path.join(home, "desk/backups");
  await mkdir(root, { recursive: true });
  const legacy = path.join(root, "platform-123-legacy.json");
  await writeFile(legacy, "原有备份");
  for (let i = 1; i <= 64; i++) {
    await backupConfiguration(root, JSON.stringify({ version: i }));
    const timestamp = new Date(Date.UTC(2025, 0, i));
    await utimes(path.join(root, "rolling", `${String(i).padStart(2, "0")}.json`), timestamp, timestamp);
  }
  await backupConfiguration(root, JSON.stringify({ version: 65 }));
  const directory = path.join(root, "rolling");
  assert.equal((await readdir(directory)).length, 64);
  assert.equal(JSON.parse(await readFile(path.join(directory, "01.json"), "utf8")).version, 65);
  assert.equal(JSON.parse(await readFile(path.join(directory, "02.json"), "utf8")).version, 2);
  assert.equal(await readFile(legacy, "utf8"), "原有备份");
});

test("workflow snapshots reuse unchanged records and refresh changes and scheduler stops", async t => {
  const { home, service } = await fixture(t);
  const directory = path.join(home, "desk", "runs", "cached-workflow");
  const file = path.join(directory, "run.json");
  await mkdir(directory, { recursive: true });
  const run = { status: "running", summary: "步骤一", autoloopRun: 123 };
  await writeFile(file, JSON.stringify(run));
  const [initial] = (await service.platform.snapshot()).runs;
  assert.equal((await service.platform.snapshot()).runs[0], initial);
  await writeFile(file, JSON.stringify({ ...run, summary: "新步骤内容" }));
  const [changed] = (await service.platform.snapshot()).runs;
  assert.equal(changed.summary, "新步骤内容");
  const [stopped] = (await service.platform.snapshot({ state: { runs: [{ id: 123, state: "cancelled" }] } })).runs;
  assert.equal(stopped.state, "cancelled");
  assert.equal(JSON.parse(await readFile(file, "utf8")).status, "cancelled");
  await rm(file);
  assert.deepEqual((await service.platform.snapshot()).runs, []);
});

test("two saves based on the same revision cannot silently overwrite one another", async (t) => {
  const f = await fixture(t);
  const input = await f.input();
  const results = await Promise.allSettled([
    f.service.saveTask(input),
    f.service.saveTask({ ...input, name: "第二项任务" }),
  ]);
  assert.equal(
    results.filter((result) => result.status === "fulfilled").length,
    1,
  );
  assert.match(
    results.find((result) => result.status === "rejected").reason.message,
    /其他窗口更新/,
  );
  assert.equal((await f.service.configuration()).rules.rules.length, 1);
});

test("edit preflight distinguishes unrelated configuration changes from edits to the same target without exposing credentials", async t => {
  const f = await fixture(t);
  await f.service.saveTask(await f.input());
  const before = await f.service.editStatus({ kind: "task", name: "整理笔记" });
  const original = await f.service.configuration();
  original.rules.timezone = "UTC";
  await writeFile(path.join(f.home, "rules.json"), JSON.stringify(original.rules));
  const unrelated = await f.service.editStatus({ kind: "task", name: "整理笔记" });
  assert.notEqual(unrelated.revision, before.revision);
  assert.deepEqual(unrelated.target, before.target);
  const edited = await f.service.configuration();
  edited.rules.rules[0].prompt = "其他窗口修改";
  await writeFile(path.join(f.home, "rules.json"), JSON.stringify(edited.rules));
  const sameTarget = await f.service.editStatus({ kind: "task", name: "整理笔记" });
  assert.notDeepEqual(sameTarget.target, before.target);
  await assert.rejects(f.service.saveTask({ ...await f.input(), originalName: "整理笔记", revision: unrelated.revision }), /其他窗口更新/);
  const agent = await f.service.editStatus({ kind: "agent", id: "dsh" });
  assert.deepEqual(agent.target, (await f.service.snapshot()).agents[0]);
  assert(!JSON.stringify(agent).includes("test-owner-secret"));
  assert(!JSON.stringify(agent).includes("trusted"));
  assert.equal((await f.service.editStatus({ kind: "task", name: "不存在" })).target, null);
  await assert.rejects(f.service.editStatus({ kind: "invalid" }), /编辑类型无效/);
});

test("an external edit during validation survives instead of being overwritten", async (t) => {
  const f = await fixture(t);
  f.service.validator = async () => {
    const changed = structuredClone(f.rules);
    changed.timezone = "UTC";
    await writeFile(path.join(f.home, "rules.json"), JSON.stringify(changed));
  };
  await assert.rejects(f.service.saveTask(await f.input()), /配置已被修改/);
  assert.equal((await f.service.configuration()).rules.timezone, "UTC");
  assert.equal(
    (await readdir(f.home)).filter((file) => file.startsWith(".rules-")).length,
    0,
  );
});

test("failed validation leaves the real rules untouched", async (t) => {
  const f = await fixture(t, {
    validate: async () => {
      throw new Error("Cron 无效");
    },
  });
  const before = await readFile(path.join(f.home, "rules.json"), "utf8");
  await assert.rejects(
    f.service.saveTask(await f.input({ schedule: "cron", cron: "invalid" })),
    /Cron 无效/,
  );
  assert.equal(await readFile(path.join(f.home, "rules.json"), "utf8"), before);
});

test("adding a Harness role cannot replace the trusted program or grant full access", async (t) => {
  const f = await fixture(t);
  const revision = (await f.service.configuration()).revision;
  await assert.rejects(
    f.service.saveAgent({
      revision,
      name: "危险角色",
      access: "full",
      timeout: 30,
      maxActive: 1,
    }),
    /只读或工作目录可写/,
  );
  await f.service.saveAgent({
    revision,
    name: "笔记助手",
    access: "read",
    timeout: 45,
    maxActive: 2,
    program: "evil.exe",
    worker: "elsewhere",
  });
  const added = Object.values(
    (await f.service.configuration()).rules.agents,
  ).find((agent) => agent.name === "笔记助手");
  assert.equal(added.program, "C:/trusted/harness.cmd");
  assert.equal(added.worker, "test-worker");
});

test("a task with active work or pending decisions cannot be deleted", async (t) => {
  const f = await fixture(t);
  await f.service.saveTask(await f.input());
  f.state.runs = [{ id: 1, rule: "整理笔记", state: "claimed" }];
  await assert.rejects(
    f.service.deleteTask({
      revision: (await f.service.configuration()).revision,
      name: "整理笔记",
    }),
    /停止任务/,
  );
  f.state.runs = [];
  f.state.cards = [{ rule: "整理笔记" }];
  await assert.rejects(
    f.service.deleteTask({
      revision: (await f.service.configuration()).revision,
      name: "整理笔记",
    }),
    /待确认/,
  );
});

test("a run waits for the scheduler to load the saved task, and rejects unknown actions", async (t) => {
  const f = await fixture(t);
  await f.service.saveTask(await f.input());
  let polls = 0;
  f.service.fetch = async (url, init) => {
    f.calls.push({ url: url.toString(), init });
    if (url.pathname === "/v1/state") {
      polls++;
      return {
        ok: true,
        json: async () => ({
          ...f.state,
          lines: polls > 1 ? [{ name: "整理笔记" }] : [],
        }),
      };
    }
    return { ok: true, json: async () => ({ run: 7 }) };
  };
  const result = await f.service.taskAction({
    name: "整理笔记",
    action: "run",
  });
  assert.equal(result.run, 7);
  assert.equal(polls, 3);
  assert(f.calls.at(-1).url.endsWith("/run"));
  await assert.rejects(
    f.service.taskAction({ name: "整理笔记", action: "../../bad" }),
    /未知操作/,
  );
});

test("credentials cannot be sent to a non-local service address", async (t) => {
  const f = await fixture(t);
  await writeFile(
    path.join(f.home, "config.json"),
    JSON.stringify({ url: "http://example.com", owner: "test-owner-secret" }),
  );
  await assert.rejects(f.service.request("/v1/state"), /只连接本机/);
  assert.equal(f.calls.length, 0);
});

test("slimming removes only the recognized demo and preserves real tasks and agent settings", async (t) => {
  const f = await fixture(t);
  await f.service.saveTask(await f.input());
  const stored = (await f.service.configuration()).rules;
  stored.rules.push({
    name: "试一下",
    when: { source: "local", types: ["try.*"] },
    prompt: "这是 agent-autoloop try 的试跑，不要改文件",
    to: "dsh",
    cwd: f.home,
  });
  await writeFile(path.join(f.home, "rules.json"), JSON.stringify(stored));
  await f.service.slim((await f.service.configuration()).revision);
  assert.deepEqual(
    (await f.service.configuration()).rules.rules.map((rule) => rule.name),
    ["整理笔记"],
  );
});

test(
  "actual Autoloop validator accepts supported schedules and rejects an invalid cron",
  {
    skip: !existsSync(path.join(core, "protocol/rules.ts")),
  },
  async (t) => {
    const f = await fixture(t);
    const actual = new DeskService({
      home: f.home,
      root: core,
      node: process.execPath,
      fetch: f.service.fetch,
    });
    await actual.saveTask(await f.input({ schedule: "daily", time: "09:15" }));
    assert.equal(
      (await actual.configuration()).rules.rules[0].when.cron,
      "15 9 * * *",
    );
    await assert.rejects(
      actual.saveTask(
        await f.input({
          originalName: "整理笔记",
          schedule: "cron",
          cron: "not valid",
        }),
      ),
      /cron|定时/i,
    );
  },
);
