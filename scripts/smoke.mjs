import { _electron as electron } from "playwright";
import { createServer } from "node:http";
import { appendFile, readdir, mkdtemp, mkdir, writeFile, readFile, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { deskPython } from "../backend/runtime-paths.mjs";
import { createWorkflow } from "../shared/workflows.mjs";
import { paperAnalysisWorkflow } from "./paper-analysis/install.mjs";
import { AGENT_CATALOG } from "../backend/external-agents.mjs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);

// Exercise the real Electron bridge and actual rule validation using an isolated scheduler.
const home = await mkdtemp(path.join(tmpdir(), "autoloop-desk-ui-"));
await mkdir("artifacts", { recursive: true });
const core =
  process.env.AUTOLOOP_DESK_CORE ?? path.resolve(import.meta.dirname, "../core");
const ruleFile = path.join(home, "rules.json");
const demoPrompt =
  "# 每日整理\n\n阅读工作目录中的 Markdown 笔记，整理今天的工作摘要。\n\n## 输出要求\n\n- 按主题归类，保留原始文件链接。\n- 提炼待办事项与需要确认的问题。\n- 输出中文，保持简洁。";
const rules = {
  timezone: "Asia/Shanghai",
  sources: { local: { name: "本机" } },
  channels: {},
  agents: {
    dsh: {
      name: "DeepSeek Harness",
      worker: "ui-test",
      use: "dsh",
      program: "C:/test-only/harness.cmd",
      access: "read",
      timeout: 30,
    },
  },
  rules: [
    {
      name: "每日笔记整理",
      when: { cron: "0 9 * * *" },
      to: "dsh",
      cwd: home,
      prompt: demoPrompt,
    },
  ],
};
await writeFile(ruleFile, JSON.stringify(rules));
await mkdir(path.join(home, "desk"));
const modelRoots = Object.fromEntries(["claude", "codex", "dsh"].map(id => [id, path.join(home, "agent-configs", id)]));
for (const directory of Object.values(modelRoots)) await mkdir(directory, { recursive: true });
await writeFile(path.join(modelRoots.claude, "settings.json"), JSON.stringify({ modelPicker: { options: [{ model: "gateway/claude", label: "本机 Claude 模型" }] }, env: { ANTHROPIC_AUTH_TOKEN: "PRIVATE-MODEL-TOKEN" } }));
await writeFile(path.join(modelRoots.codex, "config.toml"), 'model_catalog_json = "catalog.json"\n');
await writeFile(path.join(modelRoots.codex, "catalog.json"), JSON.stringify({ models: [{ slug: "gateway/codex", display_name: "本机 Codex 模型", visibility: "list" }, { slug: "hidden-review", visibility: "hide" }] }));
await writeFile(path.join(modelRoots.dsh, "settings.yaml"), 'llm-pi-ai:\n  providers:\n    gateway:\n      displayName: 本机网关\n      models:\n        - {id: group/deepseek, name: 本机 DeepSeek 模型}\n');
const initialFlow = createWorkflow("", "code"); initialFlow.name = "本机处理";
await writeFile(path.join(home, "desk/platform.json"), JSON.stringify({ version: 1,
  agents: AGENT_CATALOG.map(item => ({ ...item, enabled: item.id === "dsh", installed: item.id === "dsh", discovered: item.id !== "codex", callable: item.id === "dsh", evidence: item.id === "claude" ? [{ kind: "config", label: "配置文件", path: "fixture/.claude/settings.json" }] : [], version: item.id === "dsh" ? "0.2.2-test" : "", program: process.execPath, launch: { executable: process.execPath, args: [] }, access: "read", timeout: 30, model: "" })),
  workflows: [{ id: initialFlow.id, draft: initialFlow, published: initialFlow }],
  router: { mode: "ask", agentId: "dsh", instruction: "根据任务选择工作流" }
}));
const now = new Date().toISOString();
const flowRunId = "00000000-0000-4000-8000-000000000001";
await mkdir(path.join(home, "desk/runs", flowRunId), { recursive: true });
await writeFile(path.join(home, "desk/runs", flowRunId, "run.json"), JSON.stringify({
  workflowId: initialFlow.id, workflow: initialFlow, status: "done", createdAt: now, updatedAt: now,
  summary: "工作流长摘要。".repeat(100), autoloopRun: 99, state: { output: "完整工作流结果" },
  nodes: { process: { status: "completed", durationMs: 320, input: { input: "整理本机记录" },
    output: { output: "完整工作流结果" } } },
}));
await mkdir(path.join(home, "desk/runs", flowRunId, "agent-traces"), { recursive: true });
await writeFile(path.join(home, "desk/runs", flowRunId, "agent-traces", "process.jsonl"), [
  { type: "agent_status", at: now, agent: "codex", trace: "process", status: "started", message: "启动 Codex" },
  { type: "agent_event", at: now, agent: "codex", trace: "process", event: { type: "thread.started", thread_id: "smoke-session" } },
  { type: "agent_event", at: now, agent: "codex", trace: "process", event: {
    type: "item.started", item: { id: "command-1", type: "command_execution", command: "rg -n output", status: "in_progress" },
  } },
  { type: "agent_event", at: now, agent: "codex", trace: "process", event: {
    type: "item.completed", item: { id: "command-1", type: "command_execution", command: "rg -n output", aggregated_output: "3 matches", exit_code: 0 },
  } },
  { type: "agent_event", at: now, agent: "codex", trace: "process", event: {
    type: "item.completed", item: { id: "message-1", type: "agent_message", text: "已核对项目输出入口。" },
  } },
  ...Array.from({ length: 80 }, (_, index) => ({
    type: "agent_event", at: now, agent: "codex", trace: "process",
    event: { type: "item.completed", item: {
      id: `history-${index + 1}`, type: "agent_message",
      text: `历史核对记录 ${String(index + 1).padStart(2, "0")}：保留运行过程并验证滚动位置。`,
    } },
  })),
  { type: "agent_event", at: now, agent: "codex", trace: "process", event: { type: "turn.completed", usage: { input_tokens: 12, output_tokens: 4 } } },
  { type: "agent_status", at: now, agent: "codex", trace: "process", status: "completed", message: "Agent 调用完成" },
].map(JSON.stringify).join("\n") + "\n");
let seq = 1;
let paused = false;
const pausedWorkflowTasks = new Map();
const linkedTaskName = "关联工作流删除验收";
let nextRunId = 3;
let cards = [
  {
    id: 1,
    kind: "ask",
    state: "open",
    title: "摘要保存为什么格式？",
    text: "内容已整理完成，请选择交付格式。",
    options: ["Markdown", "纯文本"],
    about: `workflow-approval:ui-smoke:flow-${"a".repeat(48)}`,
    recommend: 0,
    rule: "每日笔记整理",
    createdAt: now,
  },
];
const runs = [
  {
    id: 2,
    rule: "每日笔记整理",
    agent: "dsh",
    state: "done",
    createdAt: now,
    summary: "已整理 8 篇笔记，提炼 3 项待办。".repeat(30),
    error: "",
    attempts: 0,
  },
  {
    id: 1,
    rule: "历史任务",
    agent: "dsh",
    state: "done",
    createdAt: now,
    summary: '<img src=x onerror="window.pwned=1">',
    error: "",
    attempts: 0,
  },
];
const calls = [];
let holdState = false;
const stateWaiters = [];
function releaseState() {
  holdState = false;
  stateWaiters.splice(0).forEach((resolve) => resolve());
}
async function waitForRule(check) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const current = JSON.parse(await readFile(ruleFile));
    if (check(current.rules)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("等待自动保存写入规则超时");
}
async function state() {
  const current = JSON.parse(await readFile(ruleFile, "utf8"));
  return {
    seq,
    now,
    timezone: "Asia/Shanghai",
    cards,
    recentCards: [],
    runs,
    nextBefore: null,
    hasMore: false,
    totals: { running: 0, queued: 0, attention: cards.length },
    spending: {
      today: {
        rounds: 2,
        tokens: 15200,
        cached: 9000,
        cost: 0,
        missingCost: 2,
      },
    },
    lines: current.rules.map((rule) => ({
      name: rule.name,
      agent: rule.to,
      source: rule.when.source,
      types: rule.when.types || [],
      paused: rule.name === linkedTaskName ? pausedWorkflowTasks.get(rule.name) ?? null : paused ? { reason: "test" } : null,
      next: rule.when.cron ? now : null,
    })),
    agents: Object.entries(current.agents).map(([id, agent]) => ({
      id,
      name: agent.name,
      online: true,
    })),
  };
}
const server = createServer(async (request, response) => {
  response.setHeader("Content-Type", "application/json");
  const token = request.url === "/v1/events" ? "ui-fixture-source" : "ui-fixture-secret";
  if (request.headers.authorization !== `Bearer ${token}`) {
    response.writeHead(401);
    return response.end("{}");
  }
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
  const url = new URL(request.url, "http://127.0.0.1");
  calls.push({
    method: request.method,
    path: decodeURIComponent(url.pathname),
    body,
  });
  try {
    if (url.pathname === "/v1/state") {
      if (holdState) await new Promise((resolve) => stateWaiters.push(resolve));
      return response.end(JSON.stringify(await state()));
    }
    if (url.pathname === "/v1/events") {
      const current = JSON.parse(await readFile(ruleFile));
      const matching = current.rules.filter(rule => rule.when.source === "local" && rule.when.types?.includes(body.type));
      for (const rule of matching) runs.unshift({ id: nextRunId++, rule: rule.name, agent: rule.to, state: "queued", createdAt: new Date().toISOString(),
        events: [{ source: "local", type: body.type, summary: body.summary }], attempts: 0 });
      seq++;
      return response.end(JSON.stringify({ event: 321, routed: matching.map(rule => rule.name), paused: [] }));
    }
    if (/\/why$/.test(url.pathname))
      return response.end(
        JSON.stringify([{ type: "finished", at: now, summary: "执行完成" }]),
      );
    if (/\/answer$/.test(url.pathname)) {
      cards = [];
      seq++;
      return response.end("{}");
    }
    if (/\/resolve$/.test(url.pathname)) {
      cards = [];
      seq++;
      return response.end("{}");
    }
    if (/\/pause$/.test(url.pathname)) {
      const name = decodeURIComponent(url.pathname.split("/")[3]);
      if (name === linkedTaskName) {
        const pause = { reason: body.reason, until: body.until ?? null };
        pausedWorkflowTasks.set(name, pause);
        seq++;
        return response.end(JSON.stringify({ changed: true, paused: pause }));
      }
      paused = true;
      seq++;
      return response.end("{}");
    }
    if (/\/resume$/.test(url.pathname)) {
      const name = decodeURIComponent(url.pathname.split("/")[3]);
      if (name === linkedTaskName) {
        seq++;
        return response.end(JSON.stringify({ changed: pausedWorkflowTasks.delete(name) }));
      }
      paused = false;
      seq++;
      return response.end("{}");
    }
    if (/\/run$/.test(url.pathname)) {
      const name = decodeURIComponent(url.pathname.split("/")[3]);
      const id = nextRunId++;
      runs.unshift({
        id,
        rule: name,
        agent: "dsh",
        state: "done",
        createdAt: now,
        summary: "摘要已生成。",
        attempts: 0,
      });
      seq++;
      await mkdir(path.join(home, "worker/runs", `${id}-1`), {
        recursive: true,
      });
      await writeFile(
        path.join(home, "worker/runs", `${id}-1/stdout-1.log`),
        JSON.stringify({
          type: "final",
          text: '# 整理结果\n\n已完成笔记归类。\n\n- 待办：核对项目进度。\n- 待确认：交付日期。\n\n<img src="x" onerror="window.pwned=1"><script>window.pwned=1</script>',
        }) + "\n",
      );
      return response.end(JSON.stringify({ run: id }));
    }
    response.writeHead(404);
    response.end("{}");
  } catch (error) {
    response.writeHead(500);
    response.end(JSON.stringify({ error: error.message }));
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
await writeFile(
  path.join(home, "config.json"),
  JSON.stringify({
    url: `http://127.0.0.1:${port}`,
    owner: "ui-fixture-secret",
    source: { name: "local", key: "ui-fixture-source" },
  }),
);
const errors = [];
let desktop;
let page;
async function holdWorkflowToggle(fail = false) {
  await desktop.evaluate(({ ipcMain }, fail) => {
    const original = ipcMain._invokeHandlers.get("desk");
    globalThis.toggleStarted = false;
    ipcMain.removeHandler("desk");
    ipcMain.handle("desk", async (...args) => {
      if (args[1] === "setWorkflowEnabled") {
        ipcMain.removeHandler("desk"); ipcMain.handle("desk", original);
        globalThis.toggleStarted = true;
        await new Promise(resolve => { globalThis.releaseToggle = resolve; });
        if (fail) throw new Error("模拟开关保存失败");
      }
      return original(...args);
    });
  }, fail);
}
async function releaseWorkflowToggle() {
  for (let attempt = 0; attempt < 50 && !await desktop.evaluate(() => globalThis.toggleStarted); attempt++) await page.waitForTimeout(50);
  assert(await desktop.evaluate(() => globalThis.toggleStarted));
  await desktop.evaluate(() => globalThis.releaseToggle());
}
async function waitForAsync(predicate, argument, options = {}) {
  const started = Date.now();
  while (Date.now() - started < (options.timeout || 30000)) {
    if (await page.evaluate(predicate, argument)) return;
    await new Promise(resolve => setTimeout(resolve, 60));
  }
  throw new Error("等待异步界面条件超时：" + predicate.toString().slice(0, 200));
}
try {
  const env = {
    ...process.env,
    AUTOLOOP_DESK_HOME: home,
    AUTOLOOP_DESK_NO_SCAN: "1",
    AUTOLOOP_DESK_CORE: core,
    CLAUDE_CONFIG_DIR: modelRoots.claude,
    CODEX_HOME: modelRoots.codex,
    DSH_HOME: modelRoots.dsh,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  desktop = await electron.launch({
    executablePath: require("electron"),
    args: ["."],
    env,
    timeout: 30000,
  });
  page = await desktop.firstWindow();
  page.on("pageerror", (error) => errors.push(error.message));
  await page.waitForSelector("#overview-traces");
  assert(await page.locator('[data-view="overview"]').isVisible());
  const titlebar = page.locator(".titlebar");
  const titlebarIcon = titlebar.getByRole("img", { name: "Autoloop" });
  await titlebarIcon.evaluate(async icon => { await icon.decode(); });
  assert.equal((await titlebar.innerText()).trim(), "");
  assert.equal(await page.locator(".sidebar").getByText("我的工作区", { exact: true }).count(), 0);
  await page.waitForSelector('[data-overview-node]');
  assert.equal(await page.locator(".trace-card").count(), 0);
  assert((await page.locator(".overview-edge").count()) > 0);
  await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].focus());
  const overviewCanvas = await page.locator("#overview-traces").boundingBox();
  const anchor = { x: overviewCanvas.x + 180, y: overviewCanvas.y + 60 };
  const anchorX = () => page.locator("#overview-graph").evaluate((svg, at) =>
    new DOMPoint(at.x, at.y).matrixTransform(svg.getScreenCTM().inverse()).x, anchor);
  const beforeWheelX = await anchorX();
  const fittedZoom = parseInt(await page.locator("#overview-zoom").textContent(), 10);
  await page.mouse.move(anchor.x, anchor.y);
  await page.keyboard.down("Control");
  try {
    await page.mouse.wheel(0, -120);
    await page.waitForFunction(expected => document.querySelector("#overview-zoom")?.textContent === expected, `${fittedZoom + 10}%`);
    assert(Math.abs(await anchorX() - beforeWheelX) < 2, "scrollable canvas should retain the graph position under the cursor");
    await page.mouse.wheel(0, 120);
    await page.waitForFunction(expected => document.querySelector("#overview-zoom")?.textContent === expected, `${fittedZoom}%`);
  } finally { await page.keyboard.up("Control"); }
  for (let attempt = 0; attempt < 8 && !await page.locator("#overview-traces").evaluate(element => element.scrollWidth > element.clientWidth + 100); attempt++) await page.locator("#overview-zoom-in").click();
  const panCanvas = await page.locator("#overview-traces").boundingBox();
  const panStart = await page.evaluate(box => {
    for (let y = Math.ceil(box.y + 45); y < box.y + box.height - 24; y += 20) {
      for (let x = Math.ceil(box.x + 220); x < box.x + box.width - 24; x += 20) {
        const target = document.elementFromPoint(x, y);
        if (target?.closest("#overview-traces") && !target.closest("[data-overview-node], button, select, input")) return { x, y };
      }
    }
    return null;
  }, panCanvas);
  assert(panStart, "overview pan test needs a blank canvas point");
  assert(await page.locator("#overview-traces").evaluate(element => element.scrollWidth > element.clientWidth));
  await page.mouse.move(panStart.x, panStart.y); await page.mouse.down();
  try {
    await page.locator("#overview-traces.panning").waitFor({ timeout: 3000 });
    await page.mouse.move(panStart.x - 180, panStart.y, { steps: 8 });
    await page.waitForFunction(() => document.querySelector("#overview-traces").scrollLeft > 0, null, { timeout: 3000 });
  } finally { await page.mouse.up(); }
  await page.locator("#overview-fit").click();
  assert.equal(await page.locator("#overview-traces").evaluate(element => element.scrollLeft), 0);
  await page.locator("#overview-run").selectOption(`flow:${flowRunId}`);
  assert.equal(await page.locator(".overview-node").count(), 4);
  const overviewRecord = path.join(home, "desk/runs", flowRunId, "run.json");
  const originalOverview = await readFile(overviewRecord, "utf8");
  const partial = JSON.parse(originalOverview);
  partial.state.workflow_outcome = "incomplete";
  await writeFile(overviewRecord, JSON.stringify(partial));
  await page.locator(".overview-node.incomplete[data-trace-action=output]").waitFor();
  assert.match(await page.locator("#overview-run option:checked").textContent(), /未完成/);
  await writeFile(overviewRecord, originalOverview);
  await page.locator(".overview-node.done[data-trace-action=output]").waitFor();
  await page.locator("#overview-run").selectOption("");
  await page.locator(`[data-trace="flow:${flowRunId}"][data-trace-action="output"]`).focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector("#overview-output-body")?.textContent.includes("完整工作流结果"));
  await page.locator("#close-overview-output").click();
  await page.locator(`[data-trace="flow:${flowRunId}"][data-trace-action="output"]`).click();
  await page.waitForFunction(() => document.querySelector("#overview-output-body")?.textContent.includes("完整工作流结果"));
  await page.locator("#close-overview-output").click();
  await page.screenshot({ path: "artifacts/overview.png" });
  await page.locator('[data-trace="native:2"][data-trace-action="task"]').click();
  await page.waitForSelector("#task-name");
  await page.locator("#close-task-panel").click();
  await page.locator('[data-view="tasks"]').click();
  await page.waitForSelector("#task-list");
  assert.equal(await page.locator("#task-name").count(), 0);
  await page.locator('[data-edit-task="每日笔记整理"]').click();
  await page.waitForSelector("#task-name");
  await page.locator("#close-task-panel").click();
  assert.equal(await page.locator("#task-name").count(), 0);
  await page.locator("#search").fill("没有这个任务");
  assert.equal(await page.locator(".task-row").count(), 0);
  await page.locator("#search").fill("");
  await page.locator('[data-edit-task="每日笔记整理"]').click();
  await page.waitForSelector("#task-name");
  await page.waitForFunction(
    () =>
      document.querySelector("#connection-text")?.textContent ===
      "调度服务已连接",
  );
  assert.equal(
    await desktop.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows()[0].isVisible(),
    ),
    true,
  );
  assert.equal(await page.evaluate(() => typeof require), "undefined");
  assert(
    !JSON.stringify(
      await page.evaluate(() => window.desk.call("snapshot")),
    ).includes("ui-fixture-secret"),
  );
  await page.screenshot({ path: "artifacts/task.png" });
  assert.equal(await page.locator("#task-schedule").inputValue(), "daily");
  assert.equal(await page.locator("#task-time").inputValue(), "09:00");
  assert.equal(await page.locator("#task-cron").isVisible(), false);
  console.log("PASS initial window, isolated bridge, live task editor");

  await page.locator("#add-item").click();
  await page.locator(".cm-content").click({ position: { x: 4, y: 12 } });
  await page.waitForSelector(".cm-cursor");
  const editorMetrics = await page.evaluate(() => {
    const line = document.querySelector(".cm-line");
    const content = document.querySelector(".cm-content");
    return {
      lineHeight: parseFloat(getComputedStyle(line).lineHeight),
      lineBox: line.getBoundingClientRect().height,
      fontSize: parseFloat(getComputedStyle(content).fontSize),
      fontFamily: getComputedStyle(content).fontFamily,
    };
  });
  assert(
    editorMetrics.lineBox <= editorMetrics.lineHeight * 1.2,
    "empty placeholder must not stretch the caret line",
  );
  assert(editorMetrics.fontSize >= 18);
  assert(editorMetrics.fontFamily.includes("Microsoft YaHei"));
  await page.screenshot({ path: "artifacts/cursor.png" });
  await page.keyboard.insertText("整理中文笔记");
  await page.keyboard.press("Enter");
  await page.keyboard.insertText("输出摘要");
  assert.equal(await page.locator(".cm-line").count(), 2);
  console.log("PASS empty editor cursor height, Chinese input and line breaks");
  await page.locator("#task-name").fill("界面验收");
  await page.locator("#task-cwd").fill(home);
  assert.equal(await page.locator("#task-workspace-access").inputValue(), "edit");
  await page.locator("#task-workspace-access").selectOption("full");
  await page.locator("#task-schedule").selectOption("daily");
  await page.locator("#task-time").fill("10:30");
  await page.locator(".cm-content").fill("阅读目录中的笔记，整理摘要。");
  await page.locator("#save-task").click();
  await page.waitForFunction(
    () =>
      document.querySelector("#delete-task") && !document.querySelector("#task-name").readOnly &&
      document.querySelector("#task-name")?.value === "界面验收" &&
      document.querySelector("#dirty-indicator")?.hidden,
  );
  let saved = JSON.parse(await readFile(ruleFile));
  const savedAgent = saved.agents[saved.rules.find(rule => rule.name === "界面验收").to];
  assert.equal(savedAgent.command[savedAgent.command.indexOf("--workspace-access") + 1], "full");
  assert.equal(await page.locator("#task-workspace-access").inputValue(), "full");
  assert.equal(
    saved.rules.find((rule) => rule.name === "界面验收").when.cron,
    "30 10 * * *",
  );
  await page.locator("#task-schedule").selectOption("weekly");
  await page.locator("#task-weekday").selectOption("5");
  await page.locator("#save-task").click();
  await page.waitForFunction(
    () => document.querySelector("#dirty-indicator")?.hidden,
  );
  saved = JSON.parse(await readFile(ruleFile));
  assert.equal(
    saved.rules.find((rule) => rule.name === "界面验收").when.cron,
    "30 10 * * 5",
  );
  assert.equal(await page.locator("#task-weekday").inputValue(), "5");
  await page.screenshot({ path: "artifacts/weekly-schedule.png" });

  await page.locator("#task-schedule").selectOption("monthly");
  await page.locator("#task-monthday").selectOption("31");
  assert(await page.locator("#monthday-note").isVisible());
  await page.locator("#save-task").click();
  await page.waitForFunction(
    () => document.querySelector("#dirty-indicator")?.hidden,
  );
  saved = JSON.parse(await readFile(ruleFile));
  assert.equal(
    saved.rules.find((rule) => rule.name === "界面验收").when.cron,
    "30 10 31 * *",
  );
  await page.locator("#schedule-advanced summary").click();
  await page.locator("#task-custom-cron").check();
  await page.locator("#task-cron").fill("0 9 * * 1-5");
  await page.locator("#save-task").click();
  await page.waitForFunction(
    () => document.querySelector("#dirty-indicator")?.hidden,
  );
  assert(await page.locator("#custom-schedule-label").isVisible());
  assert.equal(await page.locator("#task-cron").isVisible(), false);
  assert.equal(await page.locator("#task-resume").isVisible(), false);
  await page.locator("#save-task").click();
  await page.waitForFunction(
    () => document.querySelector("#dirty-indicator")?.hidden,
  );
  saved = JSON.parse(await readFile(ruleFile));
  assert.equal(
    saved.rules.find((rule) => rule.name === "界面验收").when.cron,
    "0 9 * * 1-5",
  );
  await page.locator("#schedule-advanced summary").click();
  assert.equal(await page.locator("#task-cron").inputValue(), "0 9 * * 1-5");
  await page.locator("#task-custom-cron").uncheck();
  await page.locator("#task-schedule").selectOption("daily");
  await page.locator("#task-time").fill("10:30");
  await page.locator("#save-task").click();
  await page.waitForFunction(
    () => document.querySelector("#dirty-indicator")?.hidden,
  );
  console.log(
    "PASS daily/weekly/monthly pickers and preserved advanced schedules",
  );
  await page.locator("#run-task").click();
  await page.waitForFunction(() =>
    document
      .querySelector("#task-activity")
      ?.textContent.includes("摘要已生成"),
  );
  assert(calls.some((call) => call.path === "/v1/rules/界面验收/run"));
  await page.locator("#pause-task").click();
  await page.waitForFunction(() =>
    document.querySelector("#pause-task")?.textContent.includes("恢复"),
  );
  await page.locator('[data-task-menu="界面验收"]').click();
  await page.getByRole("menuitem", { name: "重命名" }).click();
  assert(await page.locator("#task-name").evaluate(input => input === document.activeElement && input.selectionStart === 0 && input.selectionEnd === input.value.length));
  const titleField = page.locator("#task-name");
  const ime = await page.context().newCDPSession(page);
  await ime.send("Input.imeSetComposition", { text: "文", selectionStart: 1, selectionEnd: 1 });
  assert.equal(await titleField.inputValue(), "文");
  await page.waitForTimeout(1100);
  assert.equal(JSON.parse(await readFile(ruleFile)).rules.find(rule => rule.name === "界面验收").displayName, undefined);
  await ime.send("Input.insertText", { text: "文献检索任务" });
  await ime.detach();
  await titleField.press("Enter");
  await page.getByRole("button", { name: "文献检索任务的更多操作" }).waitFor();
  await page.locator("#task-name").fill("研究文献验收");
  await page.locator("#save-task").click();
  await page.getByRole("button", { name: "研究文献验收的更多操作" }).waitFor();
  assert.equal(await page.locator('[data-edit-task="界面验收"] strong').innerText(), "研究文献验收");
  assert((await page.locator("#task-activity").innerText()).includes("摘要已生成"));
  assert((await page.locator("#pause-task").innerText()).includes("恢复"));
  await page.locator("#pause-task").click();
  await page.waitForFunction(() =>
    document.querySelector("#pause-task")?.textContent.includes("暂停"),
  );
  console.log(
    "PASS task create/save/run/pause/resume with actual rules validation",
  );

  await page.locator('[data-view="history"]').click();
  const historyMetrics = await page
    .locator(".history-row")
    .first()
    .evaluate((element) => ({
      height: element.getBoundingClientRect().height,
      border: getComputedStyle(element).borderTopWidth,
      titleSize: parseFloat(
        getComputedStyle(element.querySelector(".history-name")).fontSize,
      ),
      resultSize: parseFloat(
        getComputedStyle(element.querySelector(".history-result")).fontSize,
      ),
    }));
  assert(
    historyMetrics.height === 64 && parseFloat(historyMetrics.border) >= 0.5,
    JSON.stringify(historyMetrics),
  );
  assert(historyMetrics.titleSize >= 16 && historyMetrics.resultSize >= 14);
  assert.equal(await page.locator('[data-run="2"]').evaluate(element => element.getBoundingClientRect().height), 64);
  assert(await page.locator('[data-run="2"] .history-result').evaluate(element => element.scrollWidth > element.clientWidth));
  assert((await page.locator('[data-run="2"] .history-card-meta').innerText()).includes("DeepSeek Harness"));
  await page.screenshot({ path: "artifacts/history-cards.png" });
  await page.locator('[data-run="3"]').click();
  await page.getByRole("heading", { name: "研究文献验收", exact: true }).waitFor();
  await page.waitForFunction(() =>
    document.querySelector("#record-output")?.textContent.includes("整理结果"),
  );
  assert.equal(
    await page.locator("#record-output img, #record-output script").count(),
    0,
  );
  assert.equal(await page.evaluate(() => window.pwned), undefined);
  await page.screenshot({ path: "artifacts/history.png" });
  console.log("PASS result display and untrusted Markdown sanitization");

  const continuationDirectory = path.join(home, "desk/runs/desktop-continuation-ui");
  const continuationRecord = path.join(continuationDirectory, "run.json");
  await mkdir(continuationDirectory);
  await writeFile(continuationRecord, JSON.stringify({
    id: "desktop-continuation-ui", workflowId: initialFlow.id, workflow: initialFlow, cwd: home, taskId: 3,
    originAutoloopRun: 3, autoloopRun: 3, status: "done", createdAt: now, updatedAt: now,
    state: { workflow_outcome: "incomplete" }, summary: "仍有两项未完成",
  }));
  await page.waitForSelector("details:has(#continue-task) > summary");
  assert.match(await page.locator(".record-meta").innerText(), /未完成/);
  await page.locator("#record-output").getByText("仍有两项未完成").waitFor();
  await page.getByText("继续此任务", { exact: true }).click();
  await page.locator("#continue-task textarea").fill("这次接着处理");
  assert.match(await page.locator(".record-meta").innerText(), /任务 #3/);
  assert(await page.getByRole("button", { name: "加入任务" }).isEnabled());
  await page.getByRole("button", { name: "加入任务" }).click();
  await page.waitForFunction(() => document.querySelector("#continue-task textarea")?.value === "");
  const followups = path.join(home, "desk", "task-followups");
  const requests = await readdir(followups);
  assert.equal(requests.length, 1);
  const queued = JSON.parse(await readFile(path.join(followups, requests[0]), "utf8"));
  assert.equal(queued.taskId, 3);
  assert.equal(queued.text, "这次接着处理");
  await unlink(path.join(followups, requests[0]));
  await page.locator("#back-history").click();
  await page.locator('[data-run="3"]').getByText("未完成", { exact: true }).waitFor();
  console.log("PASS overview, history and run details identify an incomplete result and still allow continuation");
  await writeFile(continuationRecord, JSON.stringify({
    id: "desktop-continuation-ui", workflowId: initialFlow.id, workflow: initialFlow, cwd: home,
    taskId: 3, originAutoloopRun: 3, autoloopRun: 3, status: "failed", error: "等待测试依赖",
    createdAt: now, updatedAt: now, source: "fixture", checkpointId: "retry-checkpoint",
    next: [initialFlow.nodes[0].id], nodes: { [initialFlow.nodes[0].id]: { status: "failed" } },
  }));
  seq++;
  await page.locator('[data-run="3"]').getByText("失败", { exact: true }).waitFor();
  await page.locator('[data-run="3"]').click();
  await page.waitForFunction(() => document.querySelector("#record-output")?.textContent.includes("等待测试依赖"));
  await desktop.evaluate(({ ipcMain }) => {
    const original = ipcMain._invokeHandlers.get("desk");
    ipcMain.removeHandler("desk");
    ipcMain.handle("desk", async (...args) => {
      if (args[1] !== "retryWorkflow") return original(...args);
      ipcMain.removeHandler("desk");
      ipcMain.handle("desk", original);
      globalThis.desktopRetry = args[2];
      return { ok: true, data: { queued: true } };
    });
  });
  await page.getByRole("button", { name: "重试失败步骤" }).click();
  await page.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("已排队重试失败步骤"));
  assert.deepEqual(await desktop.evaluate(() => globalThis.desktopRetry), { id: "desktop-continuation-ui" });
  await unlink(continuationRecord);
  seq++;
  console.log("PASS history shows the workflow failure and retries the exact run");

  await page.locator('[data-view="agents"]').click();
  await page.waitForSelector(".external-item");
  assert.equal(await page.locator(".external-item").count(), 2);
  assert.equal(await page.locator('[data-agent-id="codex"], #item-list [data-external="codex"]').count(), 0);
  assert.equal(await page.locator("#add-item").isVisible(), false);
  const density = await page.evaluate(() => ({ height: document.querySelector(".external-row").getBoundingClientRect().height, font: parseFloat(getComputedStyle(document.body).fontSize) }));
  assert(density.height <= 70, "Agent rows should be compact without reducing the body font");
  assert.equal(density.height, historyMetrics.height, "History and Agent rows should have the same height");
  assert(density.font >= 16);
  assert.equal(await page.locator(".agent-drag-handle").count(), 2);
  const unconnectedGroup = page.locator(".unconnected-agents");
  const unconnectedSummary = unconnectedGroup.locator(":scope > summary");
  assert.equal(await unconnectedSummary.innerText(), "未接入 1 个");
  assert.equal(await unconnectedGroup.getAttribute("open"), null);
  assert(await page.locator('[data-agent-id="claude"]').isHidden());
  await unconnectedSummary.press("Space");
  await page.getByText("未接入 · 1 个本机模型", { exact: true }).waitFor();
  await page.getByText("已接入 · 1 个本机模型", { exact: true }).waitFor();
  assert(await page.locator('[data-connect-agent="claude"]').isDisabled());
  assert.equal(await page.getByRole("switch", { name: "启用 DeepSeek Harness 接入" }).getAttribute("aria-checked"), "true");
  const platformFixture = path.join(home, "desk/platform.json");
  const newlyDetected = JSON.parse(await readFile(platformFixture, "utf8"));
  Object.assign(newlyDetected.agents.find(agent => agent.id === "codex"), { discovered: true, callable: true, installed: true });
  await writeFile(platformFixture, JSON.stringify(newlyDetected));
  await page.locator('#item-list [data-external="codex"]').waitFor();
  await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].focus());
  const dragHandle = await unconnectedGroup.locator('[data-drag-agent="codex"]').boundingBox();
  const beforeClaude = await page.locator('[data-agent-id="claude"]').boundingBox();
  await page.mouse.move(dragHandle.x + dragHandle.width / 2, dragHandle.y + dragHandle.height / 2);
  await page.mouse.down(); await page.mouse.move(beforeClaude.x + 10, beforeClaude.y + 4, { steps: 15 }); await page.mouse.up();
  await waitForAsync(async () => (await window.desk.call("getPlatform")).agents[0].id === "codex");
  assert.equal(await page.evaluate(async () => (await window.desk.call("getPlatform")).agents[2].id), "dsh");
  await unconnectedGroup.locator('[data-drag-agent="codex"]').focus();
  await page.keyboard.press("ArrowDown");
  await waitForAsync(async () => (await window.desk.call("getPlatform")).agents[1].id === "codex");
  await page.keyboard.press("ArrowUp");
  await waitForAsync(async () => (await window.desk.call("getPlatform")).agents[0].id === "codex");
  const codexStatus = page.locator('[data-agent-id="codex"] .external-status');
  const codexSwitch = page.getByRole("switch", { name: "启用 Codex 接入" });
  await codexStatus.getByText("1 个本机模型", { exact: true }).waitFor();
  assert.equal(await codexSwitch.getAttribute("aria-checked"), "false");
  await codexSwitch.click();
  await page.locator('[data-connect-agent="codex"][aria-checked="true"]').waitFor();
  assert.equal(await unconnectedGroup.locator('[data-agent-id="codex"]').count(), 0);
  assert.match(await codexStatus.innerText(), /已接入/);
  if (await unconnectedGroup.evaluate(element => element.open)) await unconnectedSummary.click();
  await page.locator("details.unconnected-agents:not([open])").waitFor();
  await codexSwitch.press("Space");
  await unconnectedGroup.locator('[data-connect-agent="codex"][aria-checked="false"]').waitFor({ state: "attached" });
  await codexSwitch.waitFor({ state: "hidden" });
  assert.equal(await unconnectedGroup.getAttribute("open"), null);
  assert.match(await codexStatus.textContent(), /未接入/);
  await page.evaluate(() => localStorage.setItem("autoloop.settings-draft.v1", JSON.stringify({ kind: "router", input: { mode: "agent", agentId: "", instruction: "迁移的未完成设置" } })));
  await page.reload();
  await page.locator('[data-view="agents"]').click();
  await unconnectedSummary.waitFor();
  assert.equal(await unconnectedGroup.getAttribute("open"), null);
  assert.equal(await page.locator("[data-agent-id]").first().getAttribute("data-agent-id"), "dsh");
  assert.equal(await page.evaluate(() => localStorage.getItem("autoloop.settings-draft.v1")), null);
  await page.screenshot({ path: "artifacts/agents-compact.png" });
  await page.locator('#item-list [data-external="codex"]').click();
  await page.locator('[data-agent-settings="codex"]').waitFor();
  for (const [id, value] of [["claude", "gateway/claude"], ["codex", "gateway/codex"], ["dsh", "gateway/group/deepseek"]]) {
    await page.locator(`[data-expand-agent="${id}"]`).click();
    await page.waitForSelector(`#external-model:not(:disabled) option[value="${value}"]`, { state: "attached" });
    assert.equal(await page.locator("#external-model").evaluate(element => element.tagName), "SELECT");
    assert.equal(await page.locator('#external-model option[value=""]').innerText(), "沿用默认模型");
    assert.equal(await page.locator('#external-model option[value="hidden-review"]').count(), 0);
    assert(!JSON.stringify(await page.evaluate(id => window.desk.call("agentModels", { id }), id)).includes("PRIVATE-MODEL-TOKEN"));
    await page.locator("#external-model").selectOption(value);
    await waitForAsync(async ({id,value}) => (await window.desk.call("getPlatform")).agents.find(agent => agent.id === id).model === value, { id, value });
    await page.locator(`[data-expand-agent="${id}"]`).click();
  }
  await page.reload();
  await page.locator('[data-view="agents"]').click();
  await page.locator('[data-expand-agent="dsh"]').click();
  await page.waitForSelector('#external-model:not(:disabled) option[value="gateway/group/deepseek"]', { state: "attached" });
  assert.equal(await page.locator("#external-model").inputValue(), "gateway/group/deepseek");
  assert.equal(await page.locator("#external-access").count(), 0);
  await page.screenshot({ path: "artifacts/agent-models.png" });
  await page.locator("#external-model").selectOption("");
  await waitForAsync(async () => (await window.desk.call("getPlatform")).agents.find(agent => agent.id === "dsh").model === "");
  await page.locator("#external-model").selectOption("gateway/group/deepseek");
  await waitForAsync(async () => (await window.desk.call("getPlatform")).agents.find(agent => agent.id === "dsh").model === "gateway/group/deepseek");
  const harnessModelsFile = path.join(modelRoots.dsh, "settings.yaml");
  const harnessModels = await readFile(harnessModelsFile, "utf8");
  try {
    await writeFile(harnessModelsFile, harnessModels.replace("group/deepseek", "group/replacement"));
    const harnessSettings = page.locator('[data-expand-agent="dsh"]');
    await harnessSettings.click();
    await harnessSettings.click();
    await page.waitForSelector('#external-model:not(:disabled) option[value="gateway/group/replacement"]', { state: "attached" });
    assert.equal(await page.locator('#external-model option[value="gateway/group/deepseek"]').count(), 0);
    assert.equal(await page.locator("#external-model").inputValue(), "");
    await page.locator("#external-timeout").fill("45");
    await waitForAsync(async () => {
      const agent = (await window.desk.call("getPlatform")).agents.find(entry => entry.id === "dsh");
      return agent.model === "" && agent.timeout === 45;
    });
  } finally {
    await writeFile(harnessModelsFile, harnessModels);
  }
  console.log("PASS native model dropdowns, stale model removal, autosave, restart persistence and credential isolation");
  await page.locator('[data-view="agents"]').click();
  await page.locator('[data-agent-tab="scheduler"]').click();
  await page.waitForSelector("#router-mode");
  let platform = JSON.parse(await readFile(path.join(home, "desk/platform.json")));
  assert.equal(platform.agents.find(agent => agent.id === "dsh").timeout, 45);
  assert.equal(await page.locator("#router-instruction").inputValue(), "迁移的未完成设置");
  assert.equal(await page.locator("#router-agent").inputValue(), "");
  assert((await page.locator("#router-mode").boundingBox()).height <= 38);
  await page.locator("#router-instruction").fill("没有选择 Agent 也应保留草稿并允许离开。");
  await page.locator('[data-view="history"]').click();
  await page.waitForSelector(".history-row");
  assert.equal(JSON.parse(await readFile(path.join(home, "desk/platform.json"))).router.mode, "ask");
  await page.locator('[data-view="agents"]').click();
  await page.waitForSelector('[data-expand-agent="dsh"]');
  if (!(await page.locator("#external-timeout").count())) await page.locator('[data-expand-agent="dsh"]').click();
  await page.locator("#external-timeout").fill("0");
  await page.locator('[data-view="agents"]').click();
  await page.locator('[data-agent-tab="scheduler"]').click();
  await page.waitForSelector("#router-instruction");
  assert.equal(await page.locator("#router-instruction").inputValue(), "没有选择 Agent 也应保留草稿并允许离开。");
  assert.equal(await page.locator("#router-agent").inputValue(), "");
  assert.equal(await page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem("autoloop.settings-drafts.v2"))).length), 2);
  await page.reload();
  await page.locator('[data-view="agents"]').click();
  await page.locator('[data-agent-tab="scheduler"]').click();
  await page.waitForSelector("#router-instruction");
  assert.equal(await page.locator("#router-instruction").inputValue(), "没有选择 Agent 也应保留草稿并允许离开。");
  await page.screenshot({ path: "artifacts/router-incomplete.png" });
  await page.locator('[data-view="agents"]').click();
  await page.waitForSelector('[data-expand-agent="dsh"]');
  await page.locator('[data-expand-agent="dsh"]').click();
  assert.equal(await page.locator("#external-timeout").inputValue(), "0");
  assert.equal(JSON.parse(await readFile(path.join(home, "desk/platform.json"))).agents.find(agent => agent.id === "dsh").timeout, 45);
  await page.locator("#external-timeout").fill("45");
  await page.locator('[data-view="agents"]').click();
  await page.locator('[data-agent-tab="scheduler"]').click();
  await page.waitForSelector("#router-mode");
  assert.equal(await page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem("autoloop.settings-drafts.v2"))).length), 1);
  console.log("PASS compact density, drag/keyboard order persistence, legacy draft migration, incomplete settings navigation and independent draft recovery");
  await page.locator("#router-mode").selectOption("agent");
  await page.locator("#router-agent").selectOption("dsh");
  await page.locator("#router-instruction").fill("按说明选择工作流，不执行具体任务。");
  const routerToolsList = page.getByRole("group", { name: "调度节点工具" }).locator("li");
  assert.equal(await routerToolsList.count(), 2);
  assert((await routerToolsList.nth(1).boundingBox()).y > (await routerToolsList.nth(0).boundingBox()).y);
  await routerToolsList.nth(1).getByText("截图", { exact: true }).click();
  assert.equal(await page.locator('[data-router-tool="desktop_capture"]').isChecked(), false);
  await page.locator('[data-view="workflows"]').click();
  await page.waitForSelector("#workflow-preset");
  platform = JSON.parse(await readFile(path.join(home, "desk/platform.json")));
  assert.equal(platform.router.mode, "agent");
  assert.equal(platform.router.agentId, "dsh");
  assert.deepEqual(platform.router.tools, ["task_progress"]);
  await page.locator("#workflow-preset").selectOption("code");
  await page.locator("#create-from-preset").click();
  await page.waitForSelector("#workflow-graph");
  await page.locator("#workflow-name").fill("可视化验收");
  await page.locator('[data-node="process"] rect').click();
  await page.waitForSelector("#node-code-tab");
  await page.locator("#node-type").selectOption("agent");
  const nodeAccess = page.getByLabel("工作区权限", { exact: true });
  assert.equal(await nodeAccess.inputValue(), "");
  assert.deepEqual(await nodeAccess.locator("option").allTextContents(), ["沿用任务设置", "只读", "工作区可写", "完全权限"]);
  await nodeAccess.selectOption("read");
  const readsContext = page.getByRole("checkbox", { name: "读取共享上下文" });
  const retainsSession = page.getByRole("checkbox", { name: "保留 Agent 会话" });
  assert.deepEqual(await page.locator("#node-context-options > label").allTextContents(), ["读取共享上下文", "保留 Agent 会话"]);
  const contextBox = await readsContext.boundingBox();
  const sessionBox = await retainsSession.boundingBox();
  assert.equal(sessionBox.x, contextBox.x);
  assert.equal(sessionBox.width, contextBox.width);
  assert(sessionBox.y > contextBox.y);
  assert.equal(await readsContext.isChecked(), false);
  await readsContext.check();
  await retainsSession.check();
  const nodeToolsList = page.getByRole("group", { name: "可用工具" }).locator("li");
  assert.equal(await nodeToolsList.count(), 2);
  assert((await nodeToolsList.nth(1).boundingBox()).y > (await nodeToolsList.nth(0).boundingBox()).y);
  await page.locator('[data-node-tool="task_progress"]').check();
  assert.equal(await page.locator('[data-node-tool="desktop_capture"]').isChecked(), false);
  await page.locator("#close-flow-drawer").click();
  await page.locator('[data-node="process"] rect').click();
  assert.equal(await page.locator('[data-node-tool="task_progress"]').isChecked(), true);
  assert.equal(await readsContext.isChecked(), true);
  assert.equal(await retainsSession.isChecked(), true);
  assert.equal(await nodeAccess.inputValue(), "read");
  await nodeAccess.selectOption("");
  await readsContext.uncheck();
  await retainsSession.uncheck();
  await page.locator("#node-type").selectOption("python");
  await page.locator("#node-code-tab").click();
  await page.locator("#node-code-editor .cm-content").fill('return {"output": "界面验收完成"}');
  await page.locator("#close-flow-drawer").click();
  await page.locator('[data-flow-tab="state"]').click();
  await page.locator("#add-state-field").click();
  const field = page.locator('[data-field-row]').last();
  await field.locator('[data-field="name"]').fill("count");
  await field.locator('[data-field="type"]').selectOption("number");
  await field.locator('[data-field="default"]').fill("3");
  await page.locator('[data-flow-tab="graph"]').click();
  const node = page.locator('[data-node="process"] rect');
  const box = await node.boundingBox();
  await page.mouse.move(box.x + 60, box.y + 35);
  await page.mouse.down(); await page.mouse.move(box.x + 80, box.y + 90, { steps: 8 }); await page.mouse.up();
  assert.equal(await page.locator(".graph-hint").count(), 0);
  const nodePositions = () => page.locator(".graph-node").evaluateAll(nodes => Object.fromEntries(nodes.map(node => { const m = node.transform.baseVal.getItem(0).matrix; return [node.dataset.node, { x: m.e, y: m.f }]; })));
  const canvasBox = await page.locator("#graph-canvas").boundingBox();
  const graphBoxes = await page.locator(".graph-node > rect").evaluateAll(nodes => nodes.map(node => { const r = node.getBoundingClientRect(); return { right: r.right, bottom: r.bottom }; }));
  await page.mouse.move(canvasBox.x + 5, canvasBox.y + 8);
  await page.mouse.down();
  await page.mouse.move(Math.max(...graphBoxes.map(b => b.right)) + 10, Math.max(...graphBoxes.map(b => b.bottom)) + 10, { steps: 10 });
  assert.equal(await page.locator(".graph-selection-box").count(), 1);
  await page.mouse.up();
  assert.equal(await page.locator(".graph-node.selected").count(), 3);
  await node.click({ modifiers: ["Control"] });
  assert.equal(await page.locator(".graph-node.selected").count(), 2);
  await node.click({ modifiers: ["Control"] });
  assert.equal(await page.locator(".graph-node.selected").count(), 3);
  await page.locator("#graph-canvas").focus();
  await page.keyboard.press("Control+a");
  assert.deepEqual(await page.locator(".graph-node.selected").evaluateAll(nodes => nodes.map(node => node.dataset.node)), ["__start__", "process", "__end__"]);
  const groupBefore = await nodePositions(), groupBox = await node.boundingBox();
  await page.mouse.move(groupBox.x + 60, groupBox.y + 30); await page.mouse.down();
  await page.mouse.move(groupBox.x + 108, groupBox.y + 66, { steps: 10 }); await page.mouse.up();
  const groupAfter = await nodePositions();
  assert(Math.abs(groupAfter.process.x - groupBefore.process.x - 48) < 1.5);
  assert(Math.abs(groupAfter.process.y - groupBefore.process.y - 36) < 1.5);
  for (const id of Object.keys(groupBefore)) {
    assert(Math.abs(groupAfter[id].x - groupBefore[id].x - (groupAfter.process.x - groupBefore.process.x)) < .1, "selected nodes must share the same horizontal delta");
    assert(Math.abs(groupAfter[id].y - groupBefore[id].y - (groupAfter.process.y - groupBefore.process.y)) < .1, "selected nodes must share the same vertical delta");
  }
  await waitForAsync(async expected => (await window.desk.call("getPlatform")).workflows.some(item => Math.abs((item.draft.nodes[0]?.x ?? NaN) - expected) < .1), groupAfter.process.x);
  await page.keyboard.press("Control+z");
  await page.waitForFunction(expected => [...document.querySelectorAll(".graph-node")].every(node => { const m = node.transform.baseVal.getItem(0).matrix; return m.e === expected[node.dataset.node].x && m.f === expected[node.dataset.node].y; }), groupBefore);
  await waitForAsync(async expected => (await window.desk.call("getPlatform")).workflows.some(item => Math.abs((item.draft.nodes[0]?.x ?? NaN) - expected) < .1), groupBefore.process.x);
  const viewportScale = await page.evaluate(() => window.devicePixelRatio);
  await page.mouse.move(canvasBox.x + 120, canvasBox.y + 80);
  await page.mouse.wheel(0, -120);
  assert.equal(await page.locator("#zoom-label").textContent(), "100%");
  await page.keyboard.down("Control");
  try {
    await page.mouse.wheel(0, -120);
    await page.waitForFunction(() => document.querySelector("#zoom-label")?.textContent === "110%");
    await page.mouse.wheel(0, 120);
    await page.waitForFunction(() => document.querySelector("#zoom-label")?.textContent === "100%");
    await page.mouse.wheel(0, 120);
    await page.waitForFunction(() => document.querySelector("#zoom-label")?.textContent === "90%");
  } finally { await page.keyboard.up("Control"); }
  assert.equal(await page.evaluate(() => window.devicePixelRatio), viewportScale, "wheel must zoom the canvas instead of the window");
  const scaledBefore = await nodePositions(), scaledBox = await node.boundingBox();
  await page.mouse.move(scaledBox.x + 30, scaledBox.y + 20); await page.mouse.down();
  await page.mouse.move(scaledBox.x + 66, scaledBox.y + 47, { steps: 8 }); await page.mouse.up();
  const scaledAfter = await nodePositions();
  for (const id of Object.keys(scaledBefore)) {
    assert(Math.abs(scaledAfter[id].x - scaledBefore[id].x - 40) < 1);
    assert(Math.abs(scaledAfter[id].y - scaledBefore[id].y - 30) < 1);
  }
  const cancelBox = await node.boundingBox(), beforeCancel = await nodePositions();
  await page.mouse.move(cancelBox.x + 25, cancelBox.y + 20); await page.mouse.down();
  await page.mouse.move(cancelBox.x + 65, cancelBox.y + 40, { steps: 5 });
  await page.keyboard.press("Escape"); await page.mouse.up();
  assert.deepEqual(await nodePositions(), beforeCancel, "Escape must restore the original layout");
  await page.locator("#zoom-in").click();
  console.log("PASS Ctrl+wheel in overview and workflow, rectangle selection, group drag at zoom and cancelled drag");
  const beforeAutoLayout = await nodePositions();
  await page.locator("#auto-layout").click();
  await page.waitForFunction(expected => [...document.querySelectorAll(".graph-node")].some(node => {
    const { e, f } = node.transform.baseVal.getItem(0).matrix;
    return e !== expected[node.dataset.node].x || f !== expected[node.dataset.node].y;
  }), beforeAutoLayout);
  await page.keyboard.press("Control+z");
  await page.waitForFunction(expected => [...document.querySelectorAll(".graph-node")].every(node => { const m = node.transform.baseVal.getItem(0).matrix; return m.e === expected[node.dataset.node].x && m.f === expected[node.dataset.node].y; }), beforeAutoLayout);
  await page.locator("#add-node").click();
  await page.getByRole("menu", { name: "添加节点" }).getByRole("menuitem", { name: "调用 Agent", exact: true }).click();
  assert.equal(await page.locator(".graph-node").count(), 4);
  await desktop.evaluate(({ BrowserWindow }) => {
    const contents = BrowserWindow.getAllWindows()[0].webContents;
    contents.sendInputEvent({ type: "keyDown", keyCode: "Z", modifiers: ["control"] });
    contents.sendInputEvent({ type: "keyUp", keyCode: "Z", modifiers: ["control"] });
  });
  await page.waitForSelector("#node-name", { state: "detached" });
  assert.equal(await page.locator(".graph-node").count(), 3);
  await page.locator('[data-node="process"] rect').click();
  await page.locator("#delete-node").click();
  assert.equal(await page.locator('[data-node="process"]').count(), 0);
  await page.keyboard.press("Control+z");
  await page.waitForSelector('[data-node="process"]');
  assert.equal(await page.locator(".graph-edge").count(), 2);
  await page.locator('[data-node="process"] rect').click();
  const originalNodeName = await page.locator("#node-name").inputValue();
  await page.locator("#node-name").focus();
  await page.keyboard.press("Control+a");
  assert.equal(await page.locator("#node-name").evaluate(input => input.selectionEnd - input.selectionStart), originalNodeName.length);
  await page.locator("#node-name").focus(); await page.keyboard.press("End"); await page.keyboard.type(" undo");
  await page.keyboard.press("Control+z");
  await page.waitForFunction(expected => document.querySelector("#node-name")?.value !== expected + " undo", originalNodeName);
  for (let attempt = 0; attempt < 6 && await page.locator("#node-name").inputValue() !== originalNodeName; attempt++) {
    const previousName = await page.locator("#node-name").inputValue(); await page.keyboard.press("Control+z");
    await page.waitForFunction(previous => document.querySelector("#node-name")?.value !== previous, previousName);
  }
  assert.equal(await page.locator("#node-name").inputValue(), originalNodeName);
  await page.locator("#node-code-tab").click();
  const originalNodeCode = await page.locator("#node-code-editor .cm-content").innerText();
  await page.locator("#node-code-editor .cm-content").focus(); await page.keyboard.press("Control+End"); await page.keyboard.type(" # undo");
  await page.keyboard.press("Control+z");
  await page.waitForFunction(expected => document.querySelector("#node-code-editor .cm-content")?.textContent === expected, originalNodeCode);
  assert.equal(await page.locator(".graph-node").count(), 3);
  await page.locator("#close-flow-drawer").click();
  console.log("PASS actual Ctrl+Z for saved group drag, auto layout, node add/delete, restored edges, native input and CodeMirror text undo");
  const undoConcurrentBefore = await nodePositions();
  await desktop.evaluate(({ ipcMain }) => {
    const original = ipcMain._invokeHandlers.get("desk");
    globalThis.undoSaveStarted = false;
    ipcMain.removeHandler("desk");
    ipcMain.handle("desk", async (...args) => {
      if (args[1] === "saveWorkflow") {
        ipcMain.removeHandler("desk"); ipcMain.handle("desk", original);
        globalThis.undoSaveStarted = true;
        await new Promise(resolve => { globalThis.releaseUndoSave = resolve; });
      }
      return original(...args);
    });
  });
  const concurrentBox = await node.boundingBox();
  await page.mouse.move(concurrentBox.x + 30, concurrentBox.y + 20); await page.mouse.down();
  await page.mouse.move(concurrentBox.x + 70, concurrentBox.y + 45, { steps: 6 }); await page.mouse.up();
  for (let attempt = 0; attempt < 50 && !await desktop.evaluate(() => globalThis.undoSaveStarted); attempt++) await page.waitForTimeout(50);
  assert(await desktop.evaluate(() => globalThis.undoSaveStarted));
  await page.keyboard.press("Control+z");
  await page.waitForFunction(expected => [...document.querySelectorAll(".graph-node")].every(node => { const m = node.transform.baseVal.getItem(0).matrix; return m.e === expected[node.dataset.node].x && m.f === expected[node.dataset.node].y; }), undoConcurrentBefore);
  await desktop.evaluate(() => globalThis.releaseUndoSave());
  await waitForAsync(async expected => document.querySelector("#platform-save-state")?.textContent === "已自动保存" && (await window.desk.call("getPlatform")).workflows.some(item => Math.abs((item.draft.nodes[0]?.x ?? NaN) - expected) < .1), undoConcurrentBefore.process.x);
  console.log("PASS Ctrl+Z during an in-flight autosave persists the restored layout after both writes complete");
  await page.locator("#flow-source").click();
  assert((await page.locator("#full-code-editor .cm-content").innerText()).includes("StateGraph"));
  await page.screenshot({ path: "artifacts/workflow-code.png" });
  await page.locator("#close-flow-drawer").click();
  await page.locator('[data-edge="process-end"] .edge-hit').click();
  await page.locator("#edge-action").click();
  assert.equal(await page.locator(".graph-edge").count(), 1);
  await page.keyboard.press("Control+z");
  await page.waitForSelector('[data-edge="process-end"]');
  assert.equal(await page.locator(".graph-edge").count(), 2);
  await page.locator('[data-edge="process-end"] .edge-hit').click(); await page.locator("#edge-action").click();
  const from = await page.locator('[data-out="process"]').boundingBox();
  const to = await page.locator('[data-in="__end__"]').boundingBox();
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down(); await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 }); await page.mouse.up();
  assert.equal(await page.locator(".graph-edge").count(), 2);
  await page.keyboard.press("Control+z");
  await page.waitForFunction(() => document.querySelectorAll(".graph-edge").length === 1);
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down(); await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 }); await page.mouse.up();
  assert.equal(await page.locator(".graph-edge").count(), 2);
  const existingEdges = await page.locator(".graph-edge").evaluateAll(edges => edges.map(edge => edge.dataset.edge));
  await page.locator('[data-port-node="process"][data-port="bottom"]').click();
  await page.locator('[data-port-node="__end__"][data-port="bottom"]').click();
  const conditionalEdge = await page.locator(".graph-edge").evaluateAll((edges, previous) =>
    edges.find(edge => !previous.includes(edge.dataset.edge))?.dataset.edge, existingEdges);
  assert(conditionalEdge);
  const hit = await page.locator(`[data-edge="${conditionalEdge}"] .edge-hit`).evaluate(edge => {
    const point = edge.getPointAtLength(edge.getTotalLength() / 2).matrixTransform(edge.getScreenCTM());
    return { x: point.x, y: point.y };
  });
  await page.mouse.click(hit.x, hit.y);
  await page.locator("#edge-conditional").check();
  await page.locator("#edge-field").selectOption("count");
  await page.locator("#edge-op").selectOption("gt");
  await page.locator("#edge-value").fill("0");
  assert.equal(await page.locator(".graph-edge").count(), 3);
  assert.equal(await page.locator("#publish-workflow, #delete-current-workflow, #delete-workflow").count(), 0);
  assert.equal(await page.locator(".toolbar, .breadcrumb").count(), 0);
  await page.locator("#back-workflows").click();
  await page.waitForSelector("#workflow-preset");
  const draftForEnable = JSON.parse(await readFile(path.join(home, "desk/platform.json"))).workflows.find(item => item.draft.name === "可视化验收");
  await holdWorkflowToggle();
  await page.locator(`[data-toggle-flow="${draftForEnable.id}"]`).click();
  assert.equal(await page.locator(`[data-toggle-flow="${draftForEnable.id}"]`).getAttribute("aria-checked"), "true");
  assert.equal(await page.locator(`[data-toggle-flow="${draftForEnable.id}"]`).getAttribute("aria-busy"), "true");
  assert(await page.locator(`[data-toggle-flow="${draftForEnable.id}"]`).isDisabled());
  assert(!JSON.parse(await readFile(path.join(home, "desk/platform.json"))).workflows.find(item => item.id === draftForEnable.id).published);
  await page.locator('[data-view="agents"]').click();
  await page.waitForSelector(".external-list");
  await page.locator('[data-view="workflows"]').click();
  await page.waitForSelector(`[data-toggle-flow="${draftForEnable.id}"][aria-checked="true"][aria-busy="true"]`);
  await page.locator('[data-view="agents"]').click();
  await page.waitForSelector(".external-list");
  await releaseWorkflowToggle();
  await page.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("工作流已启用"));
  assert(await page.locator('[data-agent-tab="agents"][aria-selected="true"]').isVisible(), "finishing a toggle must not replace another page");
  await page.locator('[data-view="workflows"]').click();
  await page.waitForSelector(`[data-toggle-flow="${draftForEnable.id}"][aria-checked="true"]:not([aria-busy]):not(:disabled)`);
  console.log("PASS immediate enable feedback before persistence, pending state survives navigation, completion keeps the current page");
  await page.locator(`[data-workflow="${draftForEnable.id}"]`).click();
  await page.waitForSelector("#workflow-name");
  assert.equal(await page.locator(".flow-heading .state-text").count(), 0);
  platform = JSON.parse(await readFile(path.join(home, "desk/platform.json")));
  const tested = platform.workflows.find(item => item.draft.name === "可视化验收");
  assert.equal(tested.published.fields.find(field => field.name === "count").default, 3);
  assert.equal(tested.published.nodes[0].code, 'return {"output": "界面验收完成"}');
  assert(tested.published.nodes[0].y > 100);
  assert.equal(tested.published.edges.find(edge => edge.condition)?.condition.value, 0);
  await page.locator('[data-node="process"] rect').click();
  await page.locator("#node-code-tab").click();
  const automaticCode = 'return {"output": "保存后自动生效"}';
  await page.locator("#node-code-editor .cm-content").fill(automaticCode);
  await waitForAsync(async ({id,code}) => (await window.desk.call("getPlatform")).workflows.find(item => item.id === id).published.nodes[0].code === code, { id: tested.id, code: automaticCode });
  await page.locator("#close-flow-drawer").click();
  await page.keyboard.press("Control+z");
  await waitForAsync(async ({id,code}) => (await window.desk.call("getPlatform")).workflows.find(item => item.id === id).published.nodes[0].code === code, { id: tested.id, code: tested.published.nodes[0].code });
  await page.locator('[data-node="process"] rect').click(); await page.locator("#node-code-tab").click();
  await page.locator("#node-code-editor .cm-content").fill("return { broken syntax");
  await waitForAsync(async id => (await window.desk.call("getPlatform")).workflows.find(item => item.id === id).errors.some(error => error.includes("Python 代码检查失败")), tested.id);
  assert((await page.locator("#flow-issues").innerText()).includes("当前修改未生效"));
  assert.equal((await page.evaluate(() => window.desk.call("getPlatform"))).workflows.find(item => item.id === tested.id).published.nodes[0].code, tested.published.nodes[0].code);
  await page.locator("#node-code-editor .cm-content").fill(tested.published.nodes[0].code);
  await waitForAsync(async ({id,code}) => { const item = (await window.desk.call("getPlatform")).workflows.find(item => item.id === id); return item.draft.nodes[0].code === code && !item.errors.length; }, { id: tested.id, code: tested.published.nodes[0].code });
  await page.locator("#back-workflows").click();
  await page.waitForSelector("#workflow-preset");
  assert.equal(await page.locator("[data-apply-flow]").count(), 0);
  assert.equal(await page.locator(`[data-toggle-flow="${tested.id}"]`).getAttribute("role"), "switch");
  const switchSize = await page.locator(`[data-toggle-flow="${tested.id}"]`).boundingBox();
  assert(switchSize.width <= 38 && switchSize.height <= 23);
  await page.screenshot({ path: "artifacts/workflow-switch.png" });
  console.log("PASS automatic apply for enabled workflow saves and undo, last-good version for invalid Python, and compact enable switch without apply button");
  await desktop.evaluate(({ ipcMain }) => {
    const original = ipcMain._invokeHandlers.get("desk");
    ipcMain.removeHandler("desk");
    ipcMain.handle("desk", async (...args) => {
      if (args[1] !== "renameWorkflow") return original(...args);
      ipcMain.removeHandler("desk");
      ipcMain.handle("desk", original);
      const result = await original(...args);
      await new Promise(resolve => { globalThis.releaseRenameReply = resolve; });
      return result;
    });
  });
  await page.locator(`[data-rename-flow="${tested.id}"]`).click();
  await page.locator(`[data-flow-card="${tested.id}"] [aria-label="新名称"]`).fill("重命名验收");
  await page.locator(`[data-flow-card="${tested.id}"] [aria-label="新名称"]`).press("Enter");
  for (let attempt = 0; attempt < 50 && !await desktop.evaluate(() => Boolean(globalThis.releaseRenameReply)); attempt++) await page.waitForTimeout(50);
  assert(await desktop.evaluate(() => Boolean(globalThis.releaseRenameReply)));
  await page.locator('[data-view="history"]').click();
  await page.waitForSelector(".history-row");
  await desktop.evaluate(() => globalThis.releaseRenameReply());
  await page.evaluate(async () => {
    await window.desk.call("getPlatform");
    await new Promise(requestAnimationFrame);
  });
  assert.equal(await page.locator('#content h1').textContent(), "运行记录", "finishing a rename must keep the current page");
  await page.locator('[data-view="workflows"]').click();
  await page.waitForFunction(id => document.querySelector(`[data-workflow="${id}"] strong`)?.textContent === "重命名验收", tested.id);
  let renamed = JSON.parse(await readFile(path.join(home, "desk/platform.json"))).workflows.find(item => item.id === tested.id);
  assert.equal(renamed.published.name, "重命名验收");
  console.log("PASS delayed workflow rename stays off the history page and persists the new name");
  await holdWorkflowToggle(true);
  await page.locator(`[data-toggle-flow="${tested.id}"]`).click();
  assert.equal(await page.locator(`[data-toggle-flow="${tested.id}"]`).getAttribute("aria-checked"), "false");
  assert.equal(JSON.parse(await readFile(path.join(home, "desk/platform.json"))).workflows.find(item => item.id === tested.id).enabled, true);
  await releaseWorkflowToggle();
  await page.waitForSelector(`[data-toggle-flow="${tested.id}"][aria-checked="true"]:not([aria-busy]):not(:disabled)`);
  await page.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("模拟开关保存失败"));
  assert.equal(JSON.parse(await readFile(path.join(home, "desk/platform.json"))).workflows.find(item => item.id === tested.id).enabled, true);
  console.log("PASS immediate disable feedback and rollback with an error when persistence fails");
  await page.locator(`[data-toggle-flow="${tested.id}"]`).click();
  await page.waitForSelector(`[data-toggle-flow="${tested.id}"][aria-checked="false"]:not([aria-busy]):not(:disabled)`);
  await page.reload();
  await page.locator('[data-view="workflows"]').click();
  await page.waitForSelector(`[data-toggle-flow="${tested.id}"][aria-checked="false"]`);
  assert.equal(await page.locator(`[data-workflow="${tested.id}"] strong`).innerText(), "重命名验收");
  await page.screenshot({ path: "artifacts/workflow-list-management.png" });
  await page.locator(`[data-workflow="${tested.id}"]`).click();
  await page.locator("#flow-settings").click();
  await page.locator("#workflow-description").fill("编辑后立即测试");
  await page.locator("#run-workflow").click();
  await page.locator("#flow-run-cwd").fill(home);
  await page.locator("#start-flow-run").click();
  await page.waitForSelector('#watch-run option[value="pending"]', { state: "attached" });
  await waitForAsync(async id => (await window.desk.call("getPlatform")).workflows
    .find(item => item.id === id).draft.description === "编辑后立即测试", tested.id);
  await page.locator("#watch-run").selectOption("");
  renamed = JSON.parse(await readFile(path.join(home, "desk/platform.json"))).workflows.find(item => item.id === tested.id);
  assert.equal(renamed.enabled, false, "testing must not enable a workflow");
  assert.notEqual(renamed.published.description, "编辑后立即测试");
  assert.equal(renamed.published.nodes[0].code, tested.published.nodes[0].code);
  await page.locator('[data-flow-tab="graph"]').click();
  await page.screenshot({ path: "artifacts/workflow.png" });
  await page.locator('[data-flow-tab="state"]').click();
  await page.screenshot({ path: "artifacts/workflow-state.png" });
  await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(880, 720));
  await page.locator('[data-flow-tab="graph"]').click();
  await page.locator("#flow-source").click();
  assert(await page.locator("#full-code-editor").isVisible());
  assert.equal(await page.evaluate(() => document.body.scrollWidth > window.innerWidth), false);
  await page.screenshot({ path: "artifacts/workflow-narrow.png" });
  await page.locator("#close-flow-drawer").click();
  await desktop.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1240, 850));
  console.log("PASS external Agent accordion, settings autosave, router selection, workflow creation/drag/State/Python/code/publish");

  await desktop.evaluate(({ dialog }) => {
    globalThis.nativeConfirmCount = 0;
    dialog.showMessageBox = async () => { globalThis.nativeConfirmCount++; throw new Error("Unexpected native confirmation"); };
  });
  await page.locator("#back-workflows").click();
  await page.waitForSelector("#workflow-preset");
  await page.locator(`[data-workflow="${initialFlow.id}"]`).click();
  await page.locator('[data-flow-tab="runs"]').click();
  await page.waitForSelector(`[data-flow-run="${flowRunId}"]`);
  assert.equal(await page.locator(".history-row").evaluate(element => element.getBoundingClientRect().height), density.height);
  assert((await page.locator(".history-card-meta").innerText()).includes("LangGraph"));
  await page.screenshot({ path: "artifacts/workflow-history-compact.png" });
  await page.locator(`[data-flow-run="${flowRunId}"]`).click();
  await page.waitForSelector("#flow-run-detail");
  await page.locator("#close-flow-drawer").click();
  await page.locator('[data-flow-tab="graph"]').click();
  await page.waitForSelector("#workflow-graph");
  await page.locator('[data-node="process"] rect').dispatchEvent("click");
  await page.waitForSelector("#run-inspector-scroll", { state: "visible" });
  await page.evaluate(() => {
    globalThis.__runInspectorScroll = document.querySelector("#run-inspector-scroll");
  });
  await page.waitForTimeout(2100);
  assert(await page.evaluate(() => globalThis.__runInspectorScroll === document.querySelector("#run-inspector-scroll")),
    "polling an unchanged trace must not replace the inspector DOM");
  assert((await page.locator("#run-inspector-scroll").innerText()).includes("已核对项目输出入口"));
  await page.locator("#run-inspector-scroll").evaluate(scroll => {
    scroll.scrollTop = 0;
  });
  await page.locator("#run-inspector-scroll").hover();
  await page.mouse.wheel(0, 900);
  await page.waitForTimeout(120);
  const inspectorLayout = await page.evaluate(() => {
    const scroll = document.querySelector("#run-inspector-scroll");
    const content = document.querySelector("#run-inspector-content");
    return {
      contentDisplay: getComputedStyle(content).display,
      contentOverflow: getComputedStyle(content).overflow,
      scrollHeight: scroll.scrollHeight,
      clientHeight: scroll.clientHeight,
      scrollTop: scroll.scrollTop,
      hasFooterControls: Boolean(document.querySelector("#run-inspector-copy, #run-inspector-expand, #run-inspector-follow, .ri-footer")),
      scrollbarGutter: getComputedStyle(scroll).scrollbarGutter,
    };
  });
  assert.equal(inspectorLayout.contentDisplay, "flex");
  assert.equal(inspectorLayout.contentOverflow, "hidden");
  assert(inspectorLayout.scrollHeight > inspectorLayout.clientHeight);
  assert(inspectorLayout.scrollTop > 0, "run inspector should scroll with the mouse wheel");
  assert.equal(inspectorLayout.hasFooterControls, false, "run inspector should not show copy, expand, or follow controls");
  assert.equal(inspectorLayout.scrollbarGutter, "stable", "run inspector should reserve space for its scrollbar");
  const terminal = page.locator("#run-inspector-scroll.ri-terminal");
  assert.match(await terminal.innerText(), /3 matches/);
  await terminal.evaluate(scroll => { scroll.scrollTop = 0; });
  const traceFile = path.join(home, "desk/runs", flowRunId, "agent-traces", "process.jsonl");
  const liveOutput = "刚收到新的终端输出";
  await appendFile(traceFile, JSON.stringify({
    type: "agent_event", at: new Date().toISOString(), agent: "codex", trace: "process",
    event: { type: "stdout", text: liveOutput },
  }) + "\n");
  await terminal.getByText(liveOutput, { exact: false }).waitFor();
  assert.equal(await terminal.evaluate(scroll => scroll.scrollTop), 0, "reading older output must keep its scroll position");
  assert.equal(await page.locator("[data-run-inspector-tab]").count(), 2);
  await page.locator('[data-run-inspector-tab="io"]').click();
  assert((await page.locator("#run-inspector-scroll").innerText()).includes("输入"));
  await page.locator('#watch-trace').click();
  await page.waitForSelector(".ri-terminal-node");
  assert.match(await terminal.locator(".ri-terminal-node").first().innerText(), /\[.+\]/);
  await page.screenshot({ path: "artifacts/run-inspector.png" });
  await terminal.locator('[data-run-node-result="process"]').click();
  assert.equal(await page.locator(".run-inspector").getAttribute("data-run-inspector-scope"), "node");
  assert.equal(await page.locator('[data-run-inspector-tab="io"]').getAttribute("aria-selected"), "true");
  assert.equal(await page.locator("#run-node-output [data-state-field=output] p").innerText(), "完整工作流结果");
  await page.locator("#close-flow-drawer").click();
  await page.locator("#back-workflows").click();
  await page.waitForSelector("#workflow-preset");
  await page.locator("#create-from-preset").click();
  await page.waitForSelector("#workflow-name");
  await page.locator("#workflow-name").fill("待删除 <b>草稿</b>");
  await page.locator("#flow-settings").click();
  const moduleOptionLayout = await page.getByRole("checkbox", { name: "允许其他工作流调用" }).evaluate(input => {
    const checkbox = input.getBoundingClientRect();
    const text = input.nextElementSibling.getBoundingClientRect();
    const help = document.querySelector("#workflow-limit + .help").getBoundingClientRect();
    return {
      checkboxWidth: checkbox.width,
      leftOffset: checkbox.left - help.left,
      centerOffset: (checkbox.top + checkbox.height / 2) - (text.top + text.height / 2),
      labelGap: text.left - checkbox.right,
      helpGap: Math.min(checkbox.top, text.top) - help.bottom,
    };
  });
  assert(moduleOptionLayout.checkboxWidth <= 20 && Math.abs(moduleOptionLayout.leftOffset) < 1);
  assert(Math.abs(moduleOptionLayout.centerOffset) < 1 && moduleOptionLayout.labelGap >= 6);
  assert(moduleOptionLayout.helpGap >= 8, "module permission belongs on a separate row below the step limit hint");
  assert.equal(await page.locator("#delete-workflow, #delete-current-workflow, #publish-workflow").count(), 0);
  await page.locator("#back-workflows").click();
  await page.waitForSelector("#workflow-preset");
  const deleteDraftId = JSON.parse(await readFile(path.join(home, "desk/platform.json"))).workflows.find(item => item.draft.name === "待删除 <b>草稿</b>").id;
  const deleteDraft = page.locator(`[data-delete-flow="${deleteDraftId}"]`);
  await deleteDraft.click();
  await page.waitForSelector(".app-confirm[open]");
  assert.equal(await page.locator("#app-confirm-title").innerText(), "删除工作流");
  assert((await page.locator("#app-confirm-message").innerText()).includes("<b>草稿</b>"));
  assert.equal(await page.locator("#app-confirm-message b").count(), 0);
  assert(await page.locator("[data-confirm-cancel]").evaluate(element => element === document.activeElement));
  await page.screenshot({ path: "artifacts/confirm-delete.png" });
  await page.keyboard.press("Enter");
  await page.waitForSelector(".app-confirm", { state: "detached" });
  assert(await deleteDraft.isVisible());
  await deleteDraft.click();
  await page.keyboard.press("Escape");
  await page.waitForSelector(".app-confirm", { state: "detached" });
  await deleteDraft.click();
  await page.waitForSelector(".app-confirm[open]");
  await page.mouse.click(5, 110);
  await page.waitForSelector(".app-confirm", { state: "detached" });
  await deleteDraft.click();
  await page.locator(".confirm-close").click();
  await page.waitForSelector(".app-confirm", { state: "detached" });
  await deleteDraft.click();
  await page.waitForSelector(".app-confirm[open]");
  await page.waitForFunction(() => document.activeElement?.matches("[data-confirm-cancel]"));
  await page.keyboard.press("Tab");
  assert(await page.locator("[data-confirm-accept]").evaluate(element => element === document.activeElement));
  await page.keyboard.press("Enter");
  await deleteDraft.waitFor({ state: "detached" });
  await page.waitForSelector("#workflow-preset", { timeout: 10000 });
  assert(!JSON.parse(await readFile(path.join(home, "desk/platform.json"))).workflows.some(item => item.draft.name === "待删除 <b>草稿</b>"));
  console.log("PASS deleting an incomplete workflow draft");
  await page.locator("#workflow-preset").selectOption("code");
  await page.locator("#create-from-preset").click();
  await page.locator("#workflow-name").fill("工具栏删除验收");
  assert.equal(await page.locator("#delete-current-workflow").count(), 0);
  await page.locator("#back-workflows").click();
  await page.waitForSelector("#workflow-preset");
  const extraDeleteId = JSON.parse(await readFile(path.join(home, "desk/platform.json"))).workflows.find(item => item.draft.name === "工具栏删除验收").id;
  await page.evaluate(async ({ id, cwd, name }) => {
    const platform = await window.desk.call("getPlatform");
    await window.desk.call("setWorkflowEnabled", { revision: platform.revision, id, enabled: true });
    const { revision } = await window.desk.call("snapshot");
    await window.desk.call("saveTask", { revision, name, workflowId: id, cwd, agent: "dsh", prompt: "保留任务内容", schedule: "manual" });
  }, { id: extraDeleteId, cwd: home, name: linkedTaskName });
  await page.locator(`[data-delete-flow="${extraDeleteId}"]`).click();
  assert((await page.locator("#app-confirm-message").innerText()).includes(linkedTaskName));
  assert.equal(await page.locator("[data-confirm-accept]").innerText(), "暂停任务并删除");
  await page.locator("[data-confirm-accept]").click();
  await page.locator(`[data-delete-flow="${extraDeleteId}"]`).waitFor({ state: "detached" });
  await page.waitForSelector("#workflow-preset");
  assert(!JSON.parse(await readFile(path.join(home, "desk/platform.json"))).workflows.some(item => item.draft.name === "工具栏删除验收"));
  assert.match(pausedWorkflowTasks.get(linkedTaskName)?.reason, /工作流已删除/);
  await page.locator('[data-view="tasks"]').click();
  await page.locator(`#item-list [data-task="${linkedTaskName}"]`).click();
  assert.equal(await page.locator("#task-workflow").inputValue(), extraDeleteId);
  assert.equal(await page.locator("#task-workflow option:checked").textContent(), "工作流已删除，请重新选择");
  await page.locator("#task-workflow").selectOption(initialFlow.id);
  await page.locator("#save-task").click();
  await waitForAsync(async ({ name, id }) => (await window.desk.call("snapshot")).tasks.some(task =>
    task.name === name && task.workflowId === id && task.prompt === "保留任务内容"), { name: linkedTaskName, id: initialFlow.id });
  await page.locator("#pause-task").click();
  await waitForAsync(async name => !(await window.desk.call("snapshot")).state.lines.find(line => line.name === name)?.paused, linkedTaskName);
  assert.equal(pausedWorkflowTasks.has(linkedTaskName), false);
  await page.locator("#delete-task").click();
  await page.locator("[data-confirm-accept]").click();
  await waitForRule(items => !items.some(rule => rule.name === linkedTaskName));
  await page.locator('[data-view="workflows"]').click();
  await page.waitForSelector("#workflow-preset");
  await page.locator("#create-from-preset").click();
  await page.locator("#workflow-name").fill("列表删除验收");
  await page.locator("#back-workflows").click();
  await page.waitForSelector("#workflow-preset");
  await page.waitForSelector("#workflow-preset");
  const deletable = JSON.parse(await readFile(path.join(home, "desk/platform.json"))).workflows.find(item => item.draft.name === "列表删除验收");
  assert(await page.locator(`[data-delete-flow="${deletable.id}"]`).isVisible());
  await page.locator(`[data-delete-flow="${deletable.id}"]`).click();
  await page.locator("[data-confirm-cancel]").click();
  await page.waitForSelector(".app-confirm", { state: "detached" });
  assert(JSON.parse(await readFile(path.join(home, "desk/platform.json"))).workflows.some(item => item.id === deletable.id));
  await page.locator(`[data-delete-flow="${deletable.id}"]`).click();
  await page.locator("[data-confirm-accept]").click();
  await waitForAsync(async id => !(await window.desk.call("getPlatform")).workflows.some(item => item.id === id), deletable.id);
  await page.locator('[data-view="history"]').click();
  await page.waitForSelector(".history-row");
  await page.locator('[data-view="workflows"]').click();
  await page.waitForSelector("#workflow-preset");
  assert.equal(await page.locator(`[data-delete-flow="${deletable.id}"]`).count(), 0);
  assert(JSON.parse(await readFile(path.join(home, "desk/platform.json"))).workflows.some(item => item.id === initialFlow.id));
  await page.screenshot({ path: "artifacts/workflow-delete-list.png" });
  console.log("PASS workflow list rename/enable/disable, isolated draft test, list deletion, cancel, draft cleanup and no resurrection");
  assert.equal(await desktop.evaluate(() => globalThis.nativeConfirmCount), 0);
  console.log("PASS in-app confirmation, safe text, default cancel, keyboard, Escape, close and backdrop dismissal");

  await page.locator('[data-view="inbox"]').click();
  await page.waitForSelector('[data-card="1"]');
  await page.getByRole("textbox", { name: "审核意见（选填）" }).fill("保留原有标题。");
  await page.screenshot({ path: "artifacts/inbox.png" });
  await page.locator('[data-choice="1"]').click();
  await page.waitForSelector(".empty");
  assert.equal(
    calls.find((call) => call.path === "/v1/cards/1/answer").body.choice,
    1,
  );
  assert.equal(calls.find(call => call.path === "/v1/cards/1/answer").body.text, "保留原有标题。");
  console.log("PASS answering an approval card");

  await desktop.evaluate(({ dialog }) => {
    globalThis.draftConfirmCount = 0;
    dialog.showMessageBox = async () => {
      globalThis.draftConfirmCount++;
      return { response: 1 };
    };
  });
  await page.locator('[data-view="tasks"]').click();
  await page.locator("#add-item").click();
  await page.locator("#task-name").fill("自动草稿");
  await page.locator(".cm-content").fill("还没选目录，先保留这些内容。");
  await page.locator('[data-view="history"]').click();
  await page.waitForSelector(".history-row");
  await page.locator('[data-draft]:has-text("自动草稿")').click();
  assert.equal(await page.locator("#task-name").inputValue(), "自动草稿");
  assert(
    (await page.locator(".cm-content").innerText()).includes("先保留这些内容"),
  );
  assert(
    !JSON.parse(await readFile(ruleFile)).rules.some(
      (rule) => rule.name === "自动草稿",
    ),
  );
  await page.reload();
  await page.waitForSelector("#task-name");
  assert.equal(await page.locator("#task-name").inputValue(), "自动草稿");
  await page.locator("#task-cwd").fill(home);
  await page.waitForFunction(
    () => document.querySelector("#save-state")?.textContent === "已自动保存",
  );
  assert(
    JSON.parse(await readFile(ruleFile)).rules.some(
      (rule) => rule.name === "自动草稿",
    ),
  );
  assert.equal(await desktop.evaluate(() => globalThis.draftConfirmCount), 0);
  console.log(
    "PASS partial draft navigation/reload recovery and automatic task saving without dialogs",
  );

  holdState = true;
  await page.locator(".cm-content").fill("保存中的第一版。");
  await waitForRule((rules) =>
    rules.some(
      (rule) => rule.name === "自动草稿" && rule.prompt === "保存中的第一版。",
    ),
  );
  await page.evaluate(() => {
    window.capturedEditor = document.querySelector(".cm-content");
  });
  await page.locator(".cm-content").fill("保存期间继续输入的第二版。");
  releaseState();
  await page.waitForFunction(
    () => document.querySelector("#save-state")?.textContent === "已自动保存",
  );
  await waitForRule((rules) =>
    rules.some(
      (rule) =>
        rule.name === "自动草稿" &&
        rule.prompt === "保存期间继续输入的第二版。",
    ),
  );
  assert(
    await page.evaluate(
      () => window.capturedEditor === document.querySelector(".cm-content"),
    ),
  );
  console.log(
    "PASS typing during an in-flight save preserves new content and editor identity",
  );

  await page.locator('[data-view="agents"]').click();
  await page.waitForSelector('[data-expand-agent="dsh"]');
  if (!(await page.locator("#external-timeout").count())) await page.locator('[data-expand-agent="dsh"]').click();
  await page.locator("#external-timeout").fill("50");
  await page.locator('[data-view="history"]').click();
  await page.waitForSelector(".history-row");
  assert.equal(JSON.parse(await readFile(path.join(home, "desk/platform.json"))).agents.find(agent => agent.id === "dsh").timeout, 50);
  assert.equal(await desktop.evaluate(() => globalThis.draftConfirmCount), 0);
  console.log("PASS external Agent automatic saving and navigation flush");

  await page.locator('[data-view="tasks"]').click();
  await page.locator("#add-item").click();
  await page.locator("#task-name").fill("重启草稿");
  await page.locator(".cm-content").fill("关闭后仍要恢复的内容。");
  await desktop.close();
  desktop = await electron.launch({
    executablePath: require("electron"),
    args: ["."],
    env,
    timeout: 30000,
  });
  page = await desktop.firstWindow();
  page.on("pageerror", (error) => errors.push(error.message));
  await page.waitForSelector("#task-name");
  assert.equal(await page.locator("#task-name").inputValue(), "重启草稿");
  assert(await page.getByRole("button", { name: "研究文献验收的更多操作" }).isVisible());
  assert(
    (await page.locator(".cm-content").innerText()).includes("关闭后仍要恢复"),
  );
  assert(
    !JSON.parse(await readFile(ruleFile)).rules.some(
      (rule) => rule.name === "重启草稿",
    ),
  );
  console.log(
    "PASS close/relaunch preserves incomplete drafts without creating scheduled work",
  );

  await page.locator("#add-item").click();
  await page.locator("#task-name").fill("保存中关闭");
  await page.locator("#task-cwd").fill(home);
  holdState = true;
  await page.locator(".cm-content").fill("已经写入配置但尚未收到回执。");
  await waitForRule((rules) =>
    rules.some((rule) => rule.name === "保存中关闭"),
  );
  await desktop.close();
  releaseState();
  desktop = await electron.launch({
    executablePath: require("electron"),
    args: ["."],
    env,
    timeout: 30000,
  });
  page = await desktop.firstWindow();
  page.on("pageerror", (error) => errors.push(error.message));
  await page.waitForSelector("#task-name");
  assert.equal(await page.locator("#task-name").inputValue(), "保存中关闭");
  await page.waitForFunction(
    () => document.querySelector("#save-state")?.textContent === "已自动保存",
  );
  assert.equal(
    JSON.parse(await readFile(ruleFile)).rules.filter(
      (rule) => rule.name === "保存中关闭",
    ).length,
    1,
  );
  console.log(
    "PASS close before the save reply recovers the committed task without duplication",
  );

  await page.locator('[data-view="history"]').click();
  await page.waitForSelector('[data-run="1"]');
  assert.equal(await page.locator(".history-row button").count(), 0, "delete buttons must not be nested inside row buttons");
  await page.locator('[data-delete-history="native"][data-history-id="1"]').click();
  await page.locator("[data-confirm-cancel]").click();
  assert(await page.locator('[data-run="1"]').isVisible());
  await page.screenshot({ path: "artifacts/history-delete-controls.png" });
  await page.locator('[data-delete-history="native"][data-history-id="1"]').click();
  await page.locator("[data-confirm-accept]").click();
  await page.waitForSelector('[data-run="1"]', { state: "detached" });
  await page.locator('[data-run="3"]').click();
  await page.waitForSelector('#toolbar-actions [data-delete-history]');
  await page.locator('#toolbar-actions [data-delete-history]').click();
  await page.locator("[data-confirm-accept]").click();
  await page.waitForSelector('[data-run="2"]');
  assert.equal(await page.locator('[data-run="3"]').count(), 0);

  await page.locator('[data-view="workflows"]').click();
  await page.locator(`[data-workflow="${initialFlow.id}"]`).click();
  await page.locator('[data-flow-tab="runs"]').click();
  await page.locator(`[data-delete-history="workflow"][data-history-id="${flowRunId}"]`).click();
  await page.locator("[data-confirm-accept]").click();
  await page.waitForSelector(`[data-flow-run="${flowRunId}"]`, { state: "detached" });
  await assert.rejects(readFile(path.join(home, "desk/runs", flowRunId, "run.json"), "utf8"), { code: "ENOENT" });
  const nextFlowRun = "00000000-0000-4000-8000-000000000002";
  await mkdir(path.join(home, "desk/runs", nextFlowRun));
  await writeFile(path.join(home, "desk/runs", nextFlowRun, "run.json"), JSON.stringify({ workflowId: initialFlow.id, workflow: initialFlow, status: "done", createdAt: now, updatedAt: now, summary: "清空验收" }));
  await page.waitForSelector(`[data-flow-run="${nextFlowRun}"]`);
  await page.locator("#clear-flow-history").click();
  await page.locator("[data-confirm-accept]").click();
  await page.waitForSelector(`[data-flow-run="${nextFlowRun}"]`, { state: "detached" });

  runs.unshift({ id: 90, rule: "保留运行中", agent: "dsh", state: "claimed", createdAt: now, summary: "正在运行" });
  runs.unshift({ id: 91, rule: "保留待确认", agent: "dsh", state: "done", createdAt: now, summary: "等待确认" });
  cards.push({ id: 2, kind: "ask", state: "open", rule: "保留待确认", title: "等待确认", options: ["继续"], createdAt: now });
  seq++;
  await page.locator('[data-view="history"]').click();
  await page.waitForSelector('[data-run="90"]');
  assert.equal(await page.locator('[data-delete-history][data-history-id="90"]').count(), 0);
  assert.equal(await page.locator('[data-delete-history][data-history-id="91"]').count(), 0);
  await page.locator("#clear-history").click();
  await page.screenshot({ path: "artifacts/history-clear-confirm.png" });
  await page.locator("[data-confirm-cancel]").click();
  assert(await page.locator('[data-run="2"]').isVisible());
  await page.locator("#clear-history").click();
  await page.locator("[data-confirm-accept]").click();
  await page.waitForSelector('[data-run="2"]', { state: "detached" });
  assert.equal(await page.locator(".history-row").count(), 2);
  assert(await page.locator('[data-run="90"]').isVisible());
  assert(await page.locator('[data-run="91"]').isVisible());
  assert(await page.locator("#clear-history").isDisabled());
  await page.reload();
  await page.locator('[data-view="history"]').click();
  await page.waitForSelector('[data-run="90"]');
  assert.equal(await page.locator(".history-row").count(), 2);
  assert.equal(runs.length, 6, "clearing UI history must preserve scheduler runs");
  console.log("PASS history delete/cancel, detail deletion, workflow file cleanup, protected runs and reload persistence");
  await page.locator('[data-view="tasks"]').click();
  await page.waitForSelector("#task-name");

  await page.locator('[data-view="workflows"]').click();
  await page.waitForSelector(`[data-flow="${initialFlow.id}"]`);
  await page.locator(`[data-flow="${initialFlow.id}"]`).click();
  await page.waitForSelector(`[data-flow="${initialFlow.id}"].selected`);
  await page.waitForSelector("#workflow-name");
  const openWorkflowName = await page.locator("#workflow-name").inputValue();
  assert.equal(await page.locator("[data-flow] button").count(), 0);
  await page.locator(`[data-flow-menu="${tested.id}"]`).click();
  await page.waitForSelector('[role="menu"]');
  assert.equal(await page.locator("#workflow-name").inputValue(), openWorkflowName, "opening another item's menu must not navigate");
  await page.keyboard.press("ArrowDown");
  assert(await page.locator('[data-menu-action="toggle"]').evaluate(element => element === document.activeElement));
  await page.keyboard.press("ArrowUp");
  assert(await page.locator('[data-menu-action="rename"]').evaluate(element => element === document.activeElement));
  await page.keyboard.press("Escape");
  assert(await page.locator(`[data-flow-menu="${tested.id}"]`).evaluate(element => element === document.activeElement));
  await page.locator(`[data-flow="${tested.id}"]`).click({ button: "right" });
  await page.locator('[data-menu-action="rename"]').click();
  await page.locator('[aria-label="工作流新名称"]').fill("取消这次改名");
  await page.keyboard.press("Escape");
  assert.equal((await page.evaluate(() => window.desk.call("getPlatform"))).workflows.find(flow => flow.id === tested.id).draft.name, "重命名验收");
  await page.locator(`[data-flow-menu="${tested.id}"]`).focus();
  await page.keyboard.press("Shift+F10");
  await page.keyboard.press("Enter");
  await page.locator('[aria-label="工作流新名称"]').fill("侧栏 <b>流程</b>");
  await page.locator('[aria-label="工作流新名称"]').press("Enter");
  await waitForAsync(async id => (await window.desk.call("getPlatform")).workflows.find(flow => flow.id === id).draft.name === "侧栏 <b>流程</b>", tested.id);
  await page.waitForSelector('[aria-label="工作流新名称"]', { state: "detached" });
  assert.equal(await page.locator(`[data-flow="${tested.id}"] .item-title`).innerText(), "侧栏 <b>流程</b>");
  assert.equal(await page.locator(`[data-flow="${tested.id}"] b`).count(), 0);
  assert.equal(await page.locator("#workflow-name").inputValue(), openWorkflowName);
  await page.locator(`[data-flow-menu="${tested.id}"]`).click();
  await page.locator('[data-menu-action="toggle"]').click();
  await waitForAsync(async id => (await window.desk.call("getPlatform")).workflows.find(flow => flow.id === id).enabled === true, tested.id);
  assert.equal(await page.locator("#workflow-name").inputValue(), openWorkflowName);
  await page.locator(`[data-flow-menu="${tested.id}"]`).click();
  assert.equal(await page.locator('[data-menu-action="toggle"]').innerText(), "关闭");
  await page.screenshot({ path: "artifacts/sidebar-workflow-menu.png" });
  await page.locator('[data-menu-action="toggle"]').click();
  await waitForAsync(async id => (await window.desk.call("getPlatform")).workflows.find(flow => flow.id === id).enabled === false, tested.id);
  await page.locator(`[data-flow-menu="${tested.id}"]`).click();
  await page.locator("#workflow-name").click();
  assert.equal(await page.locator('[role="menu"]').count(), 0);
  await page.locator(`[data-flow="${tested.id}"]`).dispatchEvent("contextmenu", { clientX: 1239, clientY: 849 });
  const menuBounds = await page.locator('[role="menu"]').boundingBox();
  const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
  assert(menuBounds.x >= 0 && menuBounds.y >= 0 && menuBounds.x + menuBounds.width <= viewport.width && menuBounds.y + menuBounds.height <= viewport.height);
  await page.locator("#item-list").dispatchEvent("scroll");
  assert.equal(await page.locator('[role="menu"]').count(), 0);

  await page.locator("#back-workflows").click();
  await page.waitForSelector("#workflow-preset");
  await page.locator("#workflow-preset").selectOption("code");
  await page.locator("#create-from-preset").click();
  await page.waitForSelector("#workflow-name");
  const sidebarDeleteName = await page.locator("#workflow-name").inputValue();
  const sidebarDeleteId = (await page.evaluate(() => window.desk.call("getPlatform"))).workflows.find(flow => flow.draft.name === sidebarDeleteName).id;
  await page.locator(`[data-flow="${initialFlow.id}"]`).click();
  await page.waitForSelector(`[data-flow="${initialFlow.id}"].selected`);
  const deleteMenuItem = page.locator('[data-menu-action="delete"]');
  for (let attempt = 0; attempt < 3; attempt++) {
    await page.locator(`[data-flow-menu="${sidebarDeleteId}"]`).click();
    try {
      await deleteMenuItem.click({ timeout: 4000 });
      break;
    } catch (error) {
      if (attempt === 2) throw error;
    }
  }
  await page.locator("[data-confirm-cancel]").click();
  assert(await page.locator(`[data-flow="${sidebarDeleteId}"]`).isVisible());
  await page.locator(`[data-flow-menu="${sidebarDeleteId}"]`).click();
  await page.keyboard.press("End");
  await page.keyboard.press("Enter");
  await page.locator("[data-confirm-accept]").click();
  await page.waitForSelector(`[data-flow="${sidebarDeleteId}"]`, { state: "detached" });
  assert.equal(await page.locator("#workflow-name").inputValue(), openWorkflowName, "deleting another item must retain the current editor");
  console.log("PASS sidebar workflow menu, right click, keyboard, rename/cancel/safe text, toggle, delete/cancel and preserved editor");

  await page.locator('[data-view="settings"]').click();
  await page.waitForSelector("#preference-autosave");
  assert.equal(await page.locator("#content .help").count(), 0);
  await page.locator("#preference-autosave").uncheck();
  await page.screenshot({ path: "artifacts/basic-settings.png" });
  await page.getByRole("button", { name: "关于", exact: true }).click();
  await page.getByRole("heading", { name: "关于", exact: true }).waitFor();
  assert(await page.locator('[data-view="settings"]').evaluate(button => button.classList.contains("active")));
  const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  const versionRow = page.locator("#show-version-notes");
  assert((await versionRow.innerText()).includes(version));
  const checkUpdate = page.getByRole("button", { name: "检查更新" });
  assert(await checkUpdate.isEnabled());
  const versionBounds = await versionRow.boundingBox();
  const checkBounds = await checkUpdate.boundingBox();
  const rowBounds = await page.locator(".version-update-row").boundingBox();
  assert(checkBounds.x > versionBounds.x + versionBounds.width);
  assert(Math.abs(checkBounds.y + checkBounds.height / 2 - versionBounds.y - versionBounds.height / 2) < 1);
  assert(Math.abs(checkBounds.x + checkBounds.width - rowBounds.x - rowBounds.width) < 1);
  const autoUpdate = page.getByRole("switch", { name: "自动更新" });
  assert(await autoUpdate.isDisabled());
  assert.equal(await autoUpdate.isChecked(), false);
  const notesDialog = page.getByRole("dialog", { name: "更新说明" });
  assert.equal(await notesDialog.isVisible(), false);
  await page.screenshot({ path: "artifacts/settings-about.png" });
  await versionRow.click();
  await notesDialog.waitFor();
  const bundledNotes = JSON.parse(await readFile(new URL("../src/release-notes.json", import.meta.url), "utf8"));
  assert.deepEqual(await notesDialog.locator("li").allTextContents(), bundledNotes[version] ?? []);
  await page.screenshot({ path: "artifacts/settings-release-notes.png" });
  await page.keyboard.press("Escape");
  await notesDialog.waitFor({ state: "hidden" });
  assert(await versionRow.evaluate(button => button === document.activeElement));
  await versionRow.press("Enter");
  await notesDialog.getByRole("button", { name: "关闭" }).click();
  await notesDialog.waitFor({ state: "hidden" });
  await checkUpdate.click();
  const updateDialog = page.getByRole("dialog", { name: "检查更新" });
  await updateDialog.getByText("更新服务尚未接入。").waitFor();
  assert(await updateDialog.getByRole("button", { name: "立即更新" }).isDisabled());
  await page.screenshot({ path: "artifacts/settings-update-dialog.png" });
  await updateDialog.getByRole("button", { name: "关闭" }).click();
  await updateDialog.waitFor({ state: "hidden" });
  assert(await checkUpdate.evaluate(button => button === document.activeElement));
  await page.getByRole("button", { name: "返回设置" }).click();
  assert.equal(await page.locator("#preference-autosave").isChecked(), false);
  console.log("PASS settings About, version and update alignment, both dialogs and return navigation");
  await page.reload();
  await page.locator('[data-view="settings"]').click();
  assert.equal(await page.locator("#preference-autosave").isChecked(), false);

  await page.locator('[data-view="tasks"]').click();
  await page.locator("#add-item").click();
  await page.locator("#task-name").fill("手动保存验收");
  await page.locator("#task-cwd").fill(home);
  await page.locator(".cm-content").fill("关闭自动保存后的任务内容");
  await page.waitForTimeout(1100);
  assert(!JSON.parse(await readFile(ruleFile)).rules.some(rule => rule.name === "手动保存验收"));
  await page.locator('[data-view="history"]').click();
  assert(!JSON.parse(await readFile(ruleFile)).rules.some(rule => rule.name === "手动保存验收"));
  await page.locator('[data-draft]:has-text("手动保存验收")').click();
  assert((await page.locator(".cm-content").innerText()).includes("关闭自动保存后的任务内容"));
  await page.locator("#save-task").click();
  await waitForRule(rules => rules.some(rule => rule.name === "手动保存验收"));
  await page.waitForFunction(() => document.querySelector("#delete-task") && !document.querySelector("#task-name").readOnly && document.querySelector("#dirty-indicator")?.hidden);
  assert.equal(await page.locator("#save-state").isVisible(), false);
  assert(!(await page.locator(".editor-foot").innerText()).includes("自动保存"));
  assert.equal(await page.locator("#run-task").evaluate(element => getComputedStyle(element).backgroundColor), "rgb(56, 60, 54)");

  await page.locator('[data-view="workflows"]').click();
  if (await page.locator("#back-workflows").count()) await page.locator("#back-workflows").click();
  await page.waitForSelector("#workflow-preset");
  const layout = await page.locator(".workflow-card").first().evaluate(card => {
    const status = card.querySelector(".workflow-card-actions").getBoundingClientRect(), row = card.getBoundingClientRect();
    return { height: row.height, offset: Math.abs(status.y + status.height / 2 - row.y - row.height / 2) };
  });
  assert.equal(layout.height, 64);
  assert(layout.offset < 1);
  assert.equal(await page.locator(".workflow-card .state-text, #item-list .draft-label").count(), 0);
  assert.equal(await page.locator("#create-from-preset").evaluate(element => getComputedStyle(element).backgroundColor), "rgb(255, 255, 255)");
  await page.screenshot({ path: "artifacts/workflows-compact-status.png" });
  await page.locator("#workflow-preset").selectOption("code");
  await page.locator("#create-from-preset").click();
  await page.waitForSelector("#workflow-name");
  const originalManualName = await page.locator("#workflow-name").inputValue();
  const manualWorkflowId = (await page.evaluate(() => window.desk.call("getPlatform"))).workflows.find(flow => flow.draft.name === originalManualName).id;
  await page.locator("#workflow-name").fill("手动流程 A");
  await page.waitForTimeout(1000);
  assert.equal((await page.evaluate(() => window.desk.call("getPlatform"))).workflows.find(flow => flow.id === manualWorkflowId).draft.name, originalManualName);
  await page.locator("#back-workflows").click();
  await page.waitForSelector("#workflow-preset");
  await page.locator(`[data-workflow="${initialFlow.id}"]`).click();
  await page.evaluate(id => window.desk.call("setWorkflowEnabled", { id, enabled: true }), initialFlow.id);
  assert.equal((await page.evaluate(() => window.desk.call("getPlatform"))).workflows.find(flow => flow.id === initialFlow.id).enabled, true);
  await page.locator("#workflow-name").fill("手动流程 B");
  const readEnabledFlow = async () => JSON.parse(await readFile(path.join(home, "desk/platform.json"))).workflows.find(flow => flow.id === initialFlow.id);
  const beforeTesting = await readEnabledFlow();
  await page.locator("#run-workflow").click();
  await page.locator("#flow-run-cwd").fill(path.join(home, "missing-folder"));
  await page.locator("#start-flow-run").click();
  await page.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("请选择工作目录"));
  assert.deepEqual(await readEnabledFlow(), beforeTesting);
  await page.locator("#flow-run-cwd").fill(home);
  await page.locator("#start-flow-run").click();
  await page.waitForSelector('#watch-run option[value="pending"]', { state: "attached" });
  const testRules = JSON.parse(await readFile(ruleFile));
  const testCommand = Object.values(testRules.agents).find(item => item.command?.includes(initialFlow.id) && item.command.includes("--test-id")).command;
  const testSnapshot = JSON.parse(await readFile(path.join(home, "desk/tests", testCommand[testCommand.indexOf("--test-id") + 1] + ".json")));
  assert.equal(testSnapshot.workflow.name, "手动流程 B");
  assert.deepEqual(await readEnabledFlow(), beforeTesting);
  await page.locator("#watch-run").selectOption("");
  console.log("PASS testing an unsaved edit leaves the enabled version intact, including invalid-directory errors");
  await page.locator("#back-workflows").click();
  await page.waitForSelector("#workflow-preset");
  await page.reload();
  await page.locator('[data-view="workflows"]').click();
  await page.waitForSelector("#workflow-name");
  assert.equal(await page.locator("#workflow-name").inputValue(), "手动流程 B");
  await page.locator(`[data-flow="${manualWorkflowId}"]`).click();
  await page.waitForSelector(`[data-flow="${manualWorkflowId}"].selected`);
  assert.equal(await page.locator("#workflow-name").inputValue(), "手动流程 A");
  await page.locator(`[data-flow-menu="${tested.id}"]`).click();
  await page.locator('[data-menu-action="toggle"]').click();
  await waitForAsync(async id => (await window.desk.call("getPlatform")).workflows.find(flow => flow.id === id).enabled === true, tested.id);
  assert.equal(await page.locator("#workflow-name").inputValue(), "手动流程 A");
  assert.equal((await page.evaluate(() => window.desk.call("getPlatform"))).workflows.find(flow => flow.id === manualWorkflowId).draft.name, originalManualName, "toggling another workflow must not commit this editor's manual draft");
  await page.locator(`[data-flow-menu="${tested.id}"]`).click();
  await page.locator('[data-menu-action="toggle"]').click();
  await waitForAsync(async id => (await window.desk.call("getPlatform")).workflows.find(flow => flow.id === id).enabled === false, tested.id);
  await page.locator("#save-platform").click();
  await waitForAsync(async id => (await window.desk.call("getPlatform")).workflows.find(flow => flow.id === id).draft.name === "手动流程 A", manualWorkflowId);
  await page.locator(`[data-flow="${initialFlow.id}"]`).click();
  await page.waitForSelector(`[data-flow="${initialFlow.id}"].selected`);
  assert.equal(await page.locator("#workflow-name").inputValue(), "手动流程 B");
  await page.keyboard.press("Control+s");
  await waitForAsync(async id => (await window.desk.call("getPlatform")).workflows.find(flow => flow.id === id).draft.name === "手动流程 B", initialFlow.id);
  const manuallyApplied = (await page.evaluate(() => window.desk.call("getPlatform"))).workflows.find(flow => flow.id === initialFlow.id);
  assert.equal(manuallyApplied.published.name, "手动流程 B", JSON.stringify({ enabled: manuallyApplied.enabled, errors: manuallyApplied.errors, draftName: manuallyApplied.draft.name, publishedName: manuallyApplied.published.name }));

  await page.locator('[data-view="agents"]').click();
  await page.waitForSelector(".external-item");
  assert.equal(await page.locator("#scan-agents, .platform-description").count(), 0);
  await page.locator('[data-expand-agent="dsh"]').click();
  await page.locator("#external-timeout").fill("51");
  await page.waitForSelector('#external-model:not(:disabled) option[value="gateway/group/deepseek"]', { state: "attached" });
  await page.locator("#external-model").selectOption("gateway/group/deepseek");
  await page.waitForTimeout(1000);
  assert.equal(JSON.parse(await readFile(path.join(home, "desk/platform.json"))).agents.find(agent => agent.id === "dsh").timeout, 50);
  assert.equal(JSON.parse(await readFile(path.join(home, "desk/platform.json"))).agents.find(agent => agent.id === "dsh").model, "");
  await page.locator('[data-view="workflows"]').click();
  await page.waitForSelector("#save-platform");
  await page.locator("#save-platform").click();
  await page.locator('[data-view="agents"]').click();
  await page.waitForSelector("#external-timeout");
  assert.equal(await page.locator("#external-timeout").inputValue(), "51");
  assert.equal(JSON.parse(await readFile(path.join(home, "desk/platform.json"))).agents.find(agent => agent.id === "dsh").timeout, 50, "saving a workflow must not submit pending Agent settings");
  await page.locator('[data-agent-tab="scheduler"]').click();
  assert.equal(await page.locator(".architecture-strip").count(), 0);
  await page.locator('[data-agent-tab="agents"]').click();
  assert.equal(await page.locator("#external-timeout").inputValue(), "51");
  await page.locator("#save-platform").click();
  await waitForAsync(async () => (await window.desk.call("getPlatform")).agents.find(agent => agent.id === "dsh").timeout === 51);
  assert.equal(JSON.parse(await readFile(path.join(home, "desk/platform.json"))).agents.find(agent => agent.id === "dsh").model, "gateway/group/deepseek");
  await page.locator('[data-agent-tab="scheduler"]').click();
  const oldInstruction = JSON.parse(await readFile(path.join(home, "desk/platform.json"))).router.instruction;
  await page.locator("#router-instruction").fill("手动调度设置");
  await page.waitForTimeout(1000);
  assert.equal(JSON.parse(await readFile(path.join(home, "desk/platform.json"))).router.instruction, oldInstruction);
  await page.locator('[data-view="history"]').click();
  await page.locator('[data-view="agents"]').click();
  await page.locator('[data-agent-tab="scheduler"]').click();
  assert.equal(await page.locator("#router-instruction").inputValue(), "手动调度设置");
  await page.locator("#save-platform").click();
  await waitForAsync(async () => (await window.desk.call("getPlatform")).router.instruction === "手动调度设置");

  await page.locator('[data-agent-tab="agents"]').click();
  await page.locator("h1").click();
  const detectionUpdate = JSON.parse(await readFile(path.join(home, "desk/platform.json")));
  detectionUpdate.agents.find(agent => agent.id === "codex").version = "detected-update";
  await writeFile(path.join(home, "desk/platform.json"), JSON.stringify(detectionUpdate));
  await page.waitForFunction(() => document.querySelector('[data-agent-id="codex"] .external-version')?.textContent.includes("detected-update"));
  assert.equal(await page.locator("#scan-agents").count(), 0);

  await page.locator('[data-view="settings"]').click();
  await page.locator("#preference-autosave").check();
  await page.locator('[data-view="tasks"]').click();
  await page.locator('[data-task="手动保存验收"]').click();
  await page.locator(".cm-content").fill("自动保存恢复");
  await waitForRule(rules => rules.some(rule => rule.name === "手动保存验收" && rule.prompt === "自动保存恢复"));
  console.log("PASS persistent autosave preference, manual task/workflow/Agent/router saving, independent flow drafts, Ctrl+S, compact aligned rows and restored button colors");

  const liveId = "live-monitor";
  const liveDispatch = { id: 987, rule: rules.rules[0].name, agent: "dsh", state: "claimed", createdAt: now, attempts: 0 };
  runs.push(liveDispatch);
  const liveDirectory = path.join(home, "desk/runs", liveId);
  await mkdir(liveDirectory, { recursive: true });
  const executedWorkflow = structuredClone(initialFlow);
  executedWorkflow.name = "执行快照";
  executedWorkflow.fields.push({ name: "metrics", type: "object", default: {}, reducer: "replace", description: "检查结果" });
  executedWorkflow.nodes.push({ id: "later", name: "执行中步骤", type: "python", x: 550, y: 90, code: 'return {}' });
  executedWorkflow.edges = [{ id: "watch-start", source: "__start__", target: "process" }, { id: "watch-next", source: "process", target: "later" }, { id: "watch-end", source: "later", target: "__end__" }];
  const liveRecord = { dispatch: { mode: "agent", agentId: "codex", agentName: "Codex 调度快照" }, id: liveId, workflowId: initialFlow.id, workflow: executedWorkflow, status: "running", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), state: { input: "测试", output: "第一步" }, activeNodes: ["later"], nodes: { process: { status: "completed", input: { input: "测试" }, output: { output: "第一步" }, durationMs: 5 }, later: { status: "running", input: { output: "第一步" } } }, edges: [{ source: "__start__", target: "process" }, { source: "process", target: "later" }] };
  liveRecord.autoloopRun = liveDispatch.id;
  await writeFile(path.join(liveDirectory, "run.json"), JSON.stringify(liveRecord));
  execFileSync(deskPython(), ["-c", `import sqlite3,json,sys
from langgraph.checkpoint.serde.jsonplus import JsonPlusSerializer
c=sqlite3.connect(sys.argv[1])
c.execute('CREATE TABLE checkpoints (thread_id TEXT, checkpoint_ns TEXT, checkpoint_id TEXT, parent_checkpoint_id TEXT, type TEXT, checkpoint BLOB, metadata TEXT)')
serde=JsonPlusSerializer()
for step,output,next_node in [(0,'','process'),(1,'## 第一步\\n\\n|天气|温度|\\n|---|---|\\n|晴|10℃|\\n\\n<img src=x onerror=alert(1)><script>window.checkpointInjected=1</script>','later')]:
 ident='00000000-0000-0000-0000-00000000000'+str(step+1)
 kind,blob=serde.dumps_typed({'ts':'2026-11-17T01:00:00+00:00','channel_values':{'input':'测试','output':output,'messages':[{'agent':'dsh','output':'**消息内容**'}],'metrics':{'count':2,'approved':True},'branch:to:'+next_node:None}})
 c.execute('INSERT INTO checkpoints VALUES (?,?,?,?,?,?,?)',('live-monitor','',ident,None if step==0 else '00000000-0000-0000-0000-000000000001',kind,blob,json.dumps({'step':step})))
c.commit()
c.close()`, path.join(liveDirectory, "checkpoints.sqlite")], { windowsHide: true });
  await page.locator('[data-view="overview"]').click();
  await page.waitForSelector('[data-trace="flow:live-monitor"][data-trace-action="workflow"]');
  const liveTrace = page.locator("#overview-graph");
  assert.equal(await liveTrace.locator('[data-trace="flow:live-monitor"][data-trace-action="dispatch"] .overview-node-title').textContent(), "Codex 调度快照");
  assert.equal(await liveTrace.locator('[data-trace="flow:live-monitor"][data-trace-action="workflow"] .overview-node-title').textContent(), "执行快照");
  assert.equal(await liveTrace.locator('[data-trace="flow:live-monitor"][data-trace-action="workflow"] rect').evaluate(element => getComputedStyle(element).animationName), "overview-live");
  const overviewRun = liveTrace.locator('[data-trace="flow:live-monitor"][data-trace-action="workflow"]');
  paused = true; seq++;
  await overviewRun.getByText("调度已暂停 · 本轮继续执行", { exact: true }).waitFor();
  liveDispatch.state = "queued"; seq++;
  await liveTrace.locator('[data-trace="flow:live-monitor"][data-trace-action="workflow"].paused').waitFor();
  assert.equal(await overviewRun.locator("rect").evaluate(element => getComputedStyle(element).animationName), "none");
  liveDispatch.state = "claimed"; seq++;
  await overviewRun.getByText("调度已暂停 · 本轮继续执行", { exact: true }).waitFor();
  await liveTrace.locator('[data-trace="flow:live-monitor"][data-trace-action="output"]').click();
  await page.waitForFunction(() => document.querySelector("#overview-output-body")?.textContent.includes("第一步"));
  await page.screenshot({ path: "artifacts/overview-live-output.png" });
  await page.locator("#close-overview-output").click();
  await page.waitForFunction(() => document.querySelector(".overview-output")?.hidden);
  await liveTrace.locator('[data-trace="flow:live-monitor"][data-trace-action="workflow"]').click();
  await page.waitForSelector('[data-node="later"].running');
  const liveCanvas = await page.locator("#graph-canvas").boundingBox();
  const liveZoom = parseInt(await page.locator("#zoom-label").textContent(), 10);
  await page.mouse.move(liveCanvas.x + 120, liveCanvas.y + 80);
  await page.keyboard.down("Control");
  try {
    await page.mouse.wheel(0, -120);
    await page.waitForFunction(expected => document.querySelector("#zoom-label")?.textContent === expected, `${liveZoom + 10}%`);
  } finally { await page.keyboard.up("Control"); }
  assert.equal(await page.locator("#workflow-name").inputValue(), "执行快照");
  assert(await page.locator("#workflow-name").evaluate(element => element.readOnly));
  assert.equal(await page.locator('[data-node="later"] rect').evaluate(element => getComputedStyle(element).animationName), "node-live");
  assert.equal(await page.locator('[data-edge="watch-next"] .edge-line').evaluate(element => getComputedStyle(element).animationName), "edge-live");
  assert.match(await page.locator(".live-run-status").innerText(), /调度已暂停 · 本轮继续执行/);
  liveDispatch.state = "queued"; seq++;
  await page.locator('[data-node="later"].paused').waitFor();
  assert.equal(await page.locator('[data-node="later"] rect').evaluate(element => getComputedStyle(element).animationName), "none");
  assert.equal(await page.locator('[data-edge="watch-next"] .edge-line').evaluate(element => getComputedStyle(element).animationName), "none");
  assert.equal(await page.locator(".live-run-status").innerText(), "已暂停");
  paused = false; liveDispatch.state = "claimed"; seq++;
  await page.locator('[data-node="later"].running').waitFor();
  await page.locator('[data-node="later"] rect').click();
  await page.waitForSelector("#live-run-inspector");
  await page.locator('[data-run-inspector-tab="io"]').click();
  assert((await page.locator("#run-inspector-scroll").innerText()).includes("第一步"));
  await page.screenshot({ path: "artifacts/live-workflow.png" });
  const report = [
    "## 第二步", "",
    "| 论文 | 发表日期 | 原文核对 | 研究问题 | 研究方法 | 实验方法 | 纳入依据 |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    "| 论文正文 | 2026-11-01 | 全文 | 延迟 | 对照 | 重复测试 | 量化指标 |",
  ].join("\n");
  liveRecord.status = "done"; liveRecord.summary = "第二步"; liveRecord.state.output = "第二步"; liveRecord.nodes.later = { ...liveRecord.nodes.later, status: "completed", output: { output: report }, durationMs: 10 }; liveRecord.edges.push({ source: "later", target: "__end__" });
  await writeFile(path.join(liveDirectory, "run.json"), JSON.stringify(liveRecord));
  runs.splice(runs.indexOf(liveDispatch), 1); seq++;
  await page.waitForSelector('[data-node="later"].completed');
  await page.waitForFunction(() => document.querySelector("#run-inspector-scroll")?.textContent.includes("第二步"));
  await writeFile(path.join(liveDirectory, "run.json"), JSON.stringify({
    ...liveRecord, state: { ...liveRecord.state, workflow_outcome: "incomplete" },
  }));
  await page.locator(".live-run-status.incomplete").waitFor();
  assert.equal(await page.locator(".live-run-status").innerText(), "未完成");
  await writeFile(path.join(liveDirectory, "run.json"), JSON.stringify(liveRecord));
  await page.locator(".live-run-status.done").waitFor();
  await page.locator('[data-run-inspector-tab="trace"]').click();
  const legacyTerminal = page.locator("#run-inspector-scroll.ri-terminal");
  assert.match(await legacyTerminal.innerText(), /节点完成 · 10 ms/);
  assert.doesNotMatch(await legacyTerminal.innerText(), /论文正文|第二步/);
  await legacyTerminal.locator('[data-run-node-result="later"]').click();
  const reportView = page.locator("#run-node-output .state-markdown");
  assert.equal(await reportView.locator("h2").innerText(), "第二步");
  assert.equal(await reportView.locator("tbody td").last().innerText(), "量化指标");
  await page.locator("#run-node-output:focus").waitFor();
  assert(await reportView.evaluate(element => {
    element.scrollLeft = element.scrollWidth;
    return element.scrollLeft > 0;
  }), "wide report tables should scroll horizontally");
  await page.locator('[data-flow-tab="checkpoints"]').click();
  await page.waitForSelector("[data-checkpoint]");
  assert.equal(await page.locator("[data-checkpoint]").count(), 2);
  assert((await page.locator(".checkpoint-snapshot").innerText()).includes("第一步"));
  assert((await page.locator(".checkpoint-snapshot").innerText()).includes("执行中步骤"));
  assert.equal(await page.locator(".checkpoint-snapshot > h3").innerText(), `${executedWorkflow.nodes[0].name} · 完成`);
  assert.equal(await page.locator('[data-state-field="output"] h2').innerText(), "第一步");
  assert.equal(await page.locator('[data-state-field="output"] table tbody td').last().innerText(), "10℃");
  assert.equal(await page.locator('.checkpoint-snapshot img, .checkpoint-snapshot script').count(), 0);
  assert.equal(await page.evaluate(() => window.checkpointInjected), undefined);
  assert((await page.locator('[data-state-field="metrics"]').innerText()).includes("检查结果"));
  assert((await page.locator('[data-state-field="metrics"]').innerText()).includes("是"));
  assert.equal(await page.locator(".state-raw").evaluate(item => item.open), false);
  await page.locator('[data-state-field="messages"] > details > summary').click();
  await page.locator('.state-messages > details > summary').click();
  assert.equal(await page.locator(".state-messages strong").innerText(), "消息内容");
  await page.waitForTimeout(2100);
  assert(await page.locator('[data-state-field="messages"] > details').evaluate(item => item.open));
  await page.locator("[data-checkpoint]").last().click();
  assert.equal(await page.locator(".checkpoint-snapshot > h3").innerText(), "开始");
  await page.locator("#resume-checkpoint").waitFor();
  await writeFile(path.join(liveDirectory, "run.json"), JSON.stringify({ ...liveRecord, testId: "isolated-preview" }));
  await page.locator("#resume-checkpoint").waitFor({ state: "detached" });
  assert.equal(await page.locator("[data-checkpoint]").count(), 2, "test checkpoints remain readable");
  const blockedCheckpoint = await page.evaluate(id => window.desk.call("retryWorkflow", {
    id, checkpointId: "00000000-0000-0000-0000-000000000001", latest: true,
  }), liveId);
  assert.match(blockedCheckpoint.error, /测试/);
  await writeFile(path.join(liveDirectory, "run.json"), JSON.stringify(liveRecord));
  await page.locator("#resume-checkpoint").waitFor();
  assert.equal(JSON.parse(await readFile(path.join(liveDirectory, "run.json"))).state.output, "第二步");
  await page.screenshot({ path: "artifacts/live-checkpoints.png" });
  const nextLiveDirectory = path.join(home, "desk/runs/live-next");
  await mkdir(nextLiveDirectory, { recursive: true });
  await writeFile(path.join(nextLiveDirectory, "run.json"), JSON.stringify({ ...liveRecord, id: "live-next", autoloopRun: undefined, status: "running", createdAt: new Date().toISOString() }));
  await page.waitForTimeout(2100);
  assert.equal(await page.locator("#checkpoint-run").inputValue(), "live-monitor", "opening an explicit run from overview must stay on that run");
  await page.locator(`[data-flow="${initialFlow.id}"]`).click();
  await page.waitForSelector('[data-node="later"].completed');
  await page.locator('[data-flow-tab="checkpoints"]').click();
  await page.waitForFunction(() => document.querySelector("#checkpoint-run")?.value === "live-next");
  await page.waitForFunction(() => document.querySelectorAll("[data-checkpoint]").length === 0);
  assert(!existsSync(path.join(nextLiveDirectory, "checkpoints.sqlite")), "monitoring a queued run must not create a checkpoint database");
  await page.locator('[data-flow-tab="graph"]').click();
  await page.locator("#watch-run").selectOption("");
  assert.equal(await page.locator('[data-node="later"]').count(), 0, "returning to edit must restore the draft graph");
  assert.equal(await page.locator("#workflow-name").inputValue(), "手动流程 B");
  console.log("PASS automatic live run binding, execution snapshot, real node/edge animations, live node I/O, completion, checkpoint State/next/diff and preserved draft");

  await page.locator('[data-view="tasks"]').click();
  await page.locator("#add-item").click();
  await page.locator("#task-name").fill("新笔记事件验收");
  await page.locator("#task-workflow").selectOption(initialFlow.id);
  await page.locator("#task-cwd").fill(home);
  await page.locator("#task-schedule").selectOption("event");
  await page.locator("#task-event-types").fill("note.created");
  await page.locator("#task-editor .cm-content").fill("整理示例笔记");
  await page.locator("#task-event-test summary").click();
  await page.locator("#task-event-detail").fill("测试输入：今天记录了一条新笔记。");
  await page.locator("#task-send-event").click();
  await page.waitForFunction(() => document.querySelector("#toast")?.textContent.includes("测试事件 #321 已提交"));
  assert.equal(calls.find(call => call.path === "/v1/events").body.detail, "测试输入：今天记录了一条新笔记。");
  assert.deepEqual(JSON.parse(await readFile(ruleFile)).rules.find(rule => rule.name === "新笔记事件验收").when, { source: "local", types: ["note.created"] });
  await page.locator('[data-view="overview"]').click();
  await page.waitForSelector('.overview-node[data-trace-action="event"]');
  assert((await page.locator("#overview-graph").textContent()).includes("note.created"));
  console.log("PASS event task editor, test event submission and overview event node");

  await page.locator('[data-view="connections"]').click();
  await page.waitForFunction(() => document.querySelector("[data-connection-status]")?.textContent === "未连接");
  assert.equal(await page.locator('[data-view="connections"]').innerText(), "消息接入");
  const feishuSwitch = page.getByRole("switch", { name: "启用飞书接入" });
  assert.equal((await page.locator(".message-connections .external-row").boundingBox()).height, density.height);
  assert(await page.locator("#feishu-settings").isHidden());
  assert.equal(await feishuSwitch.getAttribute("aria-checked"), "false");
  await page.locator(".message-connections .external-expand").click();
  await page.waitForSelector("#feishu-settings");
  assert.match(await page.locator("#feishu-settings").innerText(), /扫码接入/);
  assert.equal(await page.locator("#feishu-settings input").count(), 0);
  assert.match(await page.evaluate(async () => {
    try {
      await window.desk.call("feishuConnect", { appId: "cli_fixturemanual", appSecret: "fixture_manual_secret" });
    } catch (error) { return error.message; }
    return "";
  }), /先扫码接入飞书/);
  await page.locator(".message-connections .external-expand").click();
  assert(await page.locator("#feishu-settings").isHidden());
  assert(!existsSync(path.join(home, "desk/feishu.json")), "expanding a new connection must not provision a key");
  await desktop.evaluate(({ ipcMain }) => {
    const original = ipcMain._invokeHandlers.get("desk");
    const disconnected = { appId: "", hasSecret: false, bound: false, privateAccess: false, enabled: false, phase: "disconnected", problem: "", pending: 0, workspaces: [], registration: null };
    let saved = { ...disconnected };
    let rejectConnect = true;
    ipcMain.removeHandler("desk");
    ipcMain.handle("desk", async (...args) => {
      const [, method, input] = args;
      if (method === "feishuStatus") return { ok: true, data: { ...saved } };
      if (method === "feishuStartRegistration") {
        saved.registration = { phase: "scan", image: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a7ioAAAAASUVORK5CYII=" };
        return { ok: true, data: { ...saved } };
      }
      if (method === "feishuConnect") {
        if (input != null) return { ok: false, error: "重连不接受手填凭据" };
        if (rejectConnect) {
          rejectConnect = false;
          await new Promise(resolve => { globalThis.releaseConnectionSmoke = resolve; });
          return { ok: false, error: "飞书判定 App Secret 不正确（错误码 10015）。" };
        }
        saved.enabled = true;
        saved.phase = "connected";
        return { ok: true, data: { ...saved } };
      }
      if (method === "feishuDisconnect") {
        saved.registration = null;
        saved.enabled = false;
        saved.phase = "disconnected";
        return { ok: true, data: { ...saved } };
      }
      return original(...args);
    });
    globalThis.completeConnectionQr = () => {
      saved = { ...disconnected, appId: "cli_qrtestfixture", hasSecret: true, registeredByQr: true, enabled: true, phase: "connected" };
    };
    globalThis.mockSavedConnection = () => {
      saved = { ...disconnected, appId: "cli_testfixture", hasSecret: true, bound: true };
    };
    globalThis.restoreConnectionSmokeHandler = () => {
      ipcMain.removeHandler("desk");
      ipcMain.handle("desk", original);
    };
  });
  try {
    await page.locator('[data-view="tasks"]').click();
    await page.locator('[data-view="connections"]').click();
    await feishuSwitch.click();
    await page.waitForSelector("#feishu-qr");
    assert.equal(await page.locator("#feishu-settings input").count(), 0);
    assert.equal(await feishuSwitch.getAttribute("aria-checked"), "true");
    await feishuSwitch.click();
    await page.waitForSelector("#feishu-qr", { state: "hidden" });
    assert.equal(await feishuSwitch.getAttribute("aria-checked"), "false");
    await feishuSwitch.click();
    await page.waitForSelector("#feishu-qr");
    await desktop.evaluate(() => globalThis.completeConnectionQr());
    await page.waitForFunction(() => document.querySelector("[data-connection-status]")?.textContent === "已连接");
    assert(await page.getByRole("button", { name: "打开飞书机器人" }).isVisible());
    assert.equal(await page.locator("#feishu-settings input").count(), 0);
    await desktop.evaluate(() => globalThis.mockSavedConnection());
    await page.locator('[data-view="tasks"]').click();
    await page.locator('[data-view="connections"]').click();
    await feishuSwitch.click();
    await page.waitForSelector('#feishu-switch[aria-checked="true"][aria-busy="true"]');
    await desktop.evaluate(async () => {
      for (let attempt = 0; !globalThis.releaseConnectionSmoke && attempt < 200; attempt++)
        await new Promise(resolve => setTimeout(resolve, 10));
      globalThis.releaseConnectionSmoke();
    });
    await page.waitForSelector('#feishu-switch[aria-checked="false"]:not([aria-busy])');
    await page.waitForSelector("#feishu-problem");
    assert.match(await page.locator("#feishu-problem").innerText(), /10015/);
    await feishuSwitch.click();
    await page.waitForFunction(() => document.querySelector("[data-connection-status]")?.textContent === "已连接");
    assert(await page.locator("#feishu-settings").isHidden());
    assert.equal(await feishuSwitch.getAttribute("aria-checked"), "true");
    await page.screenshot({ path: "artifacts/connections-list.png" });
    assert(await page.locator(".message-connections .external-expand").isDisabled());
    assert.equal(await page.locator("#feishu-settings input").count(), 0);
    assert.equal(await page.locator("#feishu-workspaces").count(), 0);
    await feishuSwitch.click();
    await page.waitForFunction(() => document.querySelector("[data-connection-status]")?.textContent === "未连接");
    assert.equal(await feishuSwitch.getAttribute("aria-checked"), "false");
  } finally {
    await desktop.evaluate(() => {
      globalThis.releaseConnectionSmoke?.();
      globalThis.restoreConnectionSmokeHandler();
    });
  }
  console.log("PASS Feishu QR onboarding and saved reconnect with no manual credentials");
  await page.locator('[data-view="tools"]').click();
  await page.waitForSelector('[data-tool="task_progress"]');
  assert.equal(await page.locator("#tool-list [data-tool]").count(), 2);
  assert.equal(await page.locator("#tool-list [data-node-tool], #tool-list [data-router-tool]").count(), 0);
  assert.equal(await page.locator("#tool-list button").count(), 2);
  assert.equal(await page.locator("#tool-list").getByRole("switch").count(), 2);
  assert.doesNotMatch(await page.locator("#tool-list").innerText(), /试用|试截主屏/);
  const toolSwitch = page.locator('[data-tool-enabled="task_progress"]');
  await toolSwitch.click();
  await page.waitForSelector('[data-tool-enabled="task_progress"][aria-checked="false"]');
  await toolSwitch.click();
  await page.waitForSelector('[data-tool-enabled="task_progress"][aria-checked="true"]');
  console.log("PASS tools list has only global switches and both node settings list tools in separate rows");

  await page.locator('[data-view="tasks"]').click();
  await page.waitForSelector("#new-task");
  const closeTaskPanel = page.locator("#close-task-panel");
  if (await closeTaskPanel.isVisible()) await closeTaskPanel.click();
  await page.locator("#new-task").click();
  await page.locator("#task-name").fill("待删除的草稿");
  const draftDelete = page.getByRole("button", { name: "删除任务 待删除的草稿", exact: true });
  await draftDelete.click();
  await page.getByRole("dialog").getByRole("button", { name: "取消" }).click();
  assert(await draftDelete.isVisible());
  await draftDelete.click();
  await page.getByRole("dialog").getByRole("button", { name: "删除", exact: true }).click();
  await draftDelete.waitFor({ state: "detached" });
  assert.equal(await page.locator("#item-list").getByText("待删除的草稿").count(), 0);

  await page.locator("#new-task").click();
  await page.locator("#task-name").fill("待删除的一次性任务");
  await page.locator("#task-workflow").selectOption(initialFlow.id);
  await page.locator("#task-cwd").fill(home);
  await page.locator(".cm-content").fill("只执行一次。");
  await page.locator("#save-task").click();
  await waitForRule(items => items.some(item => item.name === "待删除的一次性任务"));
  await page.locator("#run-task").click();
  const mainTitle = page.locator('.task-row.task-completed [data-edit-task="待删除的一次性任务"] strong');
  const sideTitle = page.locator('.sidebar-task-row.task-completed [data-task="待删除的一次性任务"] .item-title');
  for (const title of [mainTitle, sideTitle]) {
    await title.waitFor();
    assert.equal(await title.evaluate(el => getComputedStyle(el).textDecorationLine), "line-through");
  }
  await page.waitForSelector("#run-task:not(:disabled)");
  const taskMenu = page.getByRole("button", { name: "待删除的一次性任务的更多操作" });
  await taskMenu.scrollIntoViewIfNeeded();
  await taskMenu.click();
  await page.getByRole("menu", { name: "任务操作" }).getByRole("menuitem", { name: "删除" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "删除", exact: true }).click();
  await page.locator('[data-edit-task="待删除的一次性任务"]').waitFor({ state: "detached" });
  await waitForRule(items => !items.some(item => item.name === "待删除的一次性任务"));
  assert(runs.some(item => item.rule === "待删除的一次性任务" && item.state === "done"));
  console.log("PASS task draft deletion, sidebar task deletion and completed task line-through");
  await page.locator("#new-task").click();

  const moduleSource = createWorkflow("", "code");
  moduleSource.name = "模块同步源";
  moduleSource.modulePorts = { inputs: ["input"], outputs: ["output"] };
  const moduleParent = createWorkflow("", "code");
  moduleParent.name = "模块同步验收";
  moduleParent.nodes[0] = { ...moduleParent.nodes[0], type: "module", name: "调用源流程", moduleId: moduleSource.id, inputs: { input: "input" }, outputs: { output: "output" } };
  const publish = workflow => page.evaluate(workflow => window.desk.call("saveWorkflow", { workflow, publish: true }), workflow);
  await publish(moduleSource);
  await publish(moduleParent);
  await page.locator('[data-view="workflows"]').click();
  await page.locator(`[data-flow="${moduleParent.id}"]`).click();
  await page.locator('[data-node="process"] rect').click();
  moduleSource.fields.push({ name: "translated", type: "string", default: "", reducer: "replace" });
  moduleSource.modulePorts.outputs = ["translated"];
  const blocked = (await publish(moduleSource)).workflows.find(item => item.id === moduleParent.id);
  assert.deepEqual(blocked.published.modules.process.modulePorts.outputs, ["output"]);
  await page.getByText("子流程同步失败，当前继续使用上一个可运行版本", { exact: true }).waitFor();
  await page.getByText("模块「调用源流程」的输出字段 output 已移除，请删除该映射", { exact: true }).waitFor();
  await page.getByRole("button", { name: "删除 模块输出 output 的映射" }).click();
  await page.getByRole("combobox", { name: "模块输出 translated" }).selectOption("output");
  await waitForAsync(async id => {
    const parent = (await window.desk.call("getPlatform")).workflows.find(item => item.id === id);
    return !parent.moduleSyncErrors && parent.published.nodes[0].outputs.translated === "output";
  }, moduleParent.id);
  await page.locator("#flow-issues").waitFor({ state: "hidden" });
  console.log("PASS published module mismatch warning and repairing a removed output mapping");

  const addFolder = (name, parentId = "module") => page.evaluate(async ({ name, parentId }) => {
    const result = await window.desk.call("organizeWorkflows", { action: "create", name, parentId });
    return result.workflowFolders.find(folder => folder.name === name && folder.parentId === parentId).id;
  }, { name, parentId });
  const papers = await addFolder("论文");
  const archive = await addFolder("归档");
  const original = await addFolder("原文", papers);
  await page.locator('[data-view="tasks"]').click();
  await page.locator('[data-view="workflows"]').click();
  const sidebarScroll = page.locator(".sidebar-list-region");
  const folderButton = id => page.locator(`[data-folder-toggle="${id}"]`);
  const moduleButton = page.locator(`[data-flow="${moduleParent.id}"]`);
  const dragTo = async (source, target, offset = .5) => {
    const from = await source.boundingBox(), to = await target.boundingBox();
    assert(from && to);
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(to.x + to.width / 2, to.y + to.height * offset, { steps: 8 });
  };
  await moduleButton.waitFor();
  await sidebarScroll.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await folderButton(papers).click();
  assert.equal(await folderButton(papers).getAttribute("aria-expanded"), "false");
  await dragTo(moduleButton, folderButton(papers));
  const dragPreview = page.locator(".workflow-drag-preview");
  await dragPreview.getByText(moduleParent.name, { exact: true }).waitFor();
  assert.equal(await dragPreview.evaluate(element => getComputedStyle(element).pointerEvents), "none");
  await page.locator(`[data-drop-folder="${papers}"].folder-drop-target`).waitFor();
  await page.locator(`[data-folder-toggle="${papers}"][aria-expanded="true"]`).waitFor();
  await page.mouse.up();
  await dragPreview.waitFor({ state: "detached" });
  await waitForAsync(async ({ id, folder }) => (await window.desk.call("getPlatform")).workflows.find(item => item.id === id).folderId === folder, { id: moduleParent.id, folder: papers });
  await page.locator(`[data-drop-folder="${papers}"] + .workflow-folder-items [data-flow="${moduleParent.id}"]`).waitFor();

  await dragTo(folderButton(papers), folderButton(original));
  await page.locator(".workflow-dragging").waitFor();
  assert.equal(await page.locator(`[data-drop-folder="${original}"].folder-drop-target`).count(), 0);
  await page.mouse.up();
  assert.equal(await folderButton(papers).getAttribute("aria-expanded"), "true");

  await sidebarScroll.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await dragTo(folderButton(papers), folderButton(archive));
  await dragPreview.getByText("论文", { exact: true }).waitFor();
  await page.locator(`[data-drop-folder="${archive}"].folder-drop-target`).waitFor();
  await page.mouse.up();
  await page.locator(`[data-drop-folder="${archive}"] + .workflow-folder-items [data-flow="${moduleParent.id}"]`).waitFor();
  await sidebarScroll.evaluate(element => { element.scrollTop = element.scrollHeight; });
  await dragTo(folderButton(papers), folderButton("module"));
  await page.locator('[data-drop-folder="module"].folder-drop-target').waitFor();
  await page.mouse.up();
  const folderParentIs = (id, parentId) => waitForAsync(async ({ id, parentId }) =>
    (await window.desk.call("getPlatform")).workflowFolders.find(item => item.id === id).parentId === parentId, { id, parentId });
  await folderParentIs(papers, "module");

  const scrollBefore = await sidebarScroll.evaluate(element => {
    element.scrollTop = element.scrollHeight;
    return element.scrollTop;
  });
  assert(scrollBefore > 0);
  const paperBox = await folderButton(papers).boundingBox();
  const sidebarTop = await page.locator(".sidebar-list-tools").evaluate(element => element.getBoundingClientRect().bottom);
  assert(paperBox);
  const pointerX = paperBox.x + paperBox.width / 2;
  await page.mouse.move(pointerX, paperBox.y + paperBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(pointerX, sidebarTop + 4, { steps: 8 });
  await page.waitForFunction(before => document.querySelector(".sidebar-list-region").scrollTop < before, scrollBefore);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  await dragPreview.waitFor({ state: "detached" });
  assert.equal(await sidebarScroll.evaluate(element => element.classList.contains("workflow-dragging")), false);

  const rootHeading = page.locator("[data-workflow-root]");
  await folderButton(papers).scrollIntoViewIfNeeded();
  await dragTo(folderButton(papers), rootHeading);
  await rootHeading.and(page.locator(".folder-drop-target")).waitFor();
  await page.mouse.up();
  await folderParentIs(papers, "");

  const moduleFolder = folderButton("module");
  const basicFolder = folderButton("basic");
  await sidebarScroll.evaluate(element => { element.scrollTop = 0; });
  if (await basicFolder.getAttribute("aria-expanded") === "true") await basicFolder.click();
  await moduleFolder.hover();
  await page.locator('[data-folder-menu="module"]').click();
  await page.getByRole("menuitem", { name: "重命名文件夹" }).click();
  const renameFolder = page.getByRole("dialog", { name: "重命名文件夹" });
  await renameFolder.locator("#organize-value").fill("论文工具");
  await renameFolder.getByRole("button", { name: "保存" }).click();
  await folderButton("module").getByText("论文工具").waitFor();
  await dragTo(moduleFolder, basicFolder, .12);
  await page.locator('[data-drop-folder="basic"].library-drop-before').waitFor();
  await page.mouse.up();
  const rootRows = page.locator('#item-list > .workflow-library-folder > [data-drop-folder], #item-list > [data-flow-row]');
  const rootOrder = () => rootRows.evaluateAll(rows => rows.map(row => row.dataset.dropFolder || row.dataset.flowRow));
  await page.waitForFunction(() => document.querySelector("#item-list > .workflow-library-folder > [data-drop-folder]")?.dataset.dropFolder === "module");

  await moduleButton.scrollIntoViewIfNeeded();
  await folderButton(papers).scrollIntoViewIfNeeded();
  await dragTo(moduleButton, folderButton(papers), .12);
  await page.locator(`[data-drop-folder="${papers}"].library-drop-before`).waitFor();
  await page.mouse.up();
  await page.locator(`#item-list > [data-flow-row="${moduleParent.id}"]`).waitFor();
  const reordered = await rootOrder();
  assert.equal(reordered.indexOf(moduleParent.id) + 1, reordered.indexOf(papers));
  await page.reload();
  await page.locator('[data-view="workflows"]').click();
  await folderButton("module").getByText("论文工具").waitFor();
  assert.deepEqual(await rootOrder(), reordered);
  if (await basicFolder.getAttribute("aria-expanded") === "false") await basicFolder.click();
  console.log("PASS workflow library rename, mixed sibling order, root and folder drops, cycle prevention, scrolling and reload");

  const inputFlow = createWorkflow("dsh", "code");
  inputFlow.name = "读取字段排序验收";
  for (const name of ["z_existing", "b_unchecked", "search_timeout_minutes", "a_existing"])
    inputFlow.fields.push({ name, type: "string", default: "", reducer: "replace" });
  Object.assign(inputFlow.nodes[0], { type: "agent", agentId: "dsh", outputField: "output",
    prompt: "读取字段", inputFields: ["z_existing", "a_existing"] });
  delete inputFlow.nodes[0].code;
  await page.evaluate(workflow => window.desk.call("saveWorkflow", { workflow }), inputFlow);
  await page.locator('[data-view="tasks"]').click();
  await page.locator('[data-view="workflows"]').click();
  await page.locator(`[data-flow="${inputFlow.id}"]`).click();
  await page.locator('[data-node="process"] rect').click();
  const fieldOrder = () => page.locator(".node-field-checks input").evaluateAll(items => items.map(item => item.dataset.nodeInput));
  assert.deepEqual(await fieldOrder(), ["a_existing", "z_existing", "b_unchecked", "input", "output", "search_timeout_minutes"]);
  const toggle = page.locator('[data-node-input="b_unchecked"]');
  assert(await toggle.evaluate(input => {
    const label = input.closest("label");
    return getComputedStyle(label).display === "flex" && input.getBoundingClientRect().width < label.getBoundingClientRect().width / 2;
  }));
  await toggle.click();
  assert.deepEqual((await fieldOrder()).slice(0, 3), ["a_existing", "b_unchecked", "z_existing"]);
  assert(await toggle.evaluate(input => document.activeElement === input));
  await waitForAsync(async id => {
    const { workflows } = await window.desk.call("getPlatform");
    const items = workflows.find(item => item.id === id)?.draft.nodes[0].inputFields;
    return JSON.stringify(items) === JSON.stringify(["z_existing", "a_existing", "b_unchecked"]);
  }, inputFlow.id);
  console.log("PASS selected Agent input fields sort first, align with their checkboxes and retain stored field order");

  const routeFlow = createWorkflow("", "code");
  routeFlow.name = "论文分支排版验收";
  routeFlow.positions = { start: { x: 50, y: 247 }, end: { x: 900, y: 247 } };
  const step = { ...routeFlow.nodes[0], code: "return {}" };
  routeFlow.nodes = [
    { ...step, id: "batch", name: "取下一批论文", x: 320, y: 230 },
    { ...step, id: "translate", name: "论文翻译", x: 625, y: 70 },
    { ...step, id: "summarize", name: "汇总处理结果", x: 625, y: 230 },
  ];
  routeFlow.edges = [
    { id: "start", source: "__start__", target: "batch" },
    { id: "translation", source: "batch", target: "translate", label: "还有论文", condition: { field: "input", op: "truthy" } },
    { id: "summary", source: "batch", target: "summarize", label: "处理完毕" },
    { id: "repeat", source: "translate", target: "batch", label: "取下一批", feedback: true },
    { id: "end", source: "summarize", target: "__end__" },
  ];
  await page.evaluate(workflow => window.desk.call("saveWorkflow", { workflow }), routeFlow);
  await page.locator('[data-view="tasks"]').click();
  await page.locator('[data-view="workflows"]').click();
  await page.locator(`[data-flow="${routeFlow.id}"]`).click();
  const summaryLabel = page.locator('[data-edge-label="summary"] .edge-label-hit');
  const summaryText = page.locator('[data-edge-label="summary"] text');
  const translationLabel = page.locator('[data-edge-label="translation"] .edge-label-hit');
  await summaryLabel.waitFor();
  await page.locator("#zoom-out").click();
  const labelBefore = await summaryLabel.boundingBox(), otherLabel = await translationLabel.boundingBox();
  assert(labelBefore && otherLabel);
  assert(labelBefore.x + labelBefore.width <= otherLabel.x || otherLabel.x + otherLabel.width <= labelBefore.x ||
    labelBefore.y + labelBefore.height <= otherLabel.y || otherLabel.y + otherLabel.height <= labelBefore.y);
  const summaryLine = page.locator('[data-edge="summary"] .edge-hit');
  const translationLine = page.locator('[data-edge="translation"] .edge-hit');
  const originalLine = await summaryLine.getAttribute("d");
  const originalBranch = await translationLine.getAttribute("d");
  const dragEdge = async (x, y, dx, dy) => {
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + dx, y + dy, { steps: 9 });
    await page.mouse.up();
  };
  const labelTextBox = await summaryText.boundingBox();
  assert(labelTextBox);
  await dragEdge(labelTextBox.x + labelTextBox.width / 2, labelTextBox.y + labelTextBox.height / 2, 20, 60);
  assert.equal(await summaryLine.getAttribute("d"), originalLine);
  const labelMoved = await summaryLabel.getAttribute("y"), labelX = await summaryLabel.getAttribute("x");
  const endpoints = () => summaryLine.evaluate(line => {
    const from = line.getPointAtLength(0), to = line.getPointAtLength(line.getTotalLength());
    return [from.x, from.y, to.x, to.y];
  });
  const beforePorts = await endpoints();
  const pullSummaryLine = async () => {
    const grab = await summaryLine.evaluate(line => {
      const p = line.getPointAtLength(line.getTotalLength() * .28);
      return new DOMPoint(p.x, p.y).matrixTransform(line.getScreenCTM()).toJSON();
    });
    await page.mouse.move(grab.x, grab.y);
    await page.mouse.down();
    for (const [dx, dy] of [[7, 36], [19, 75]]) {
      const pointer = { x: grab.x + dx, y: grab.y + dy };
      await page.mouse.move(pointer.x, pointer.y, { steps: 6 });
      await page.waitForFunction(pointer => {
        const line = document.querySelector('[data-edge="summary"] .edge-hit');
        const endpoints = line.getAttribute("d").split(" C").slice(1);
        return endpoints.some(segment => {
          const [x, y] = segment.split(" ").at(-1).split(",").map(Number);
          const bend = new DOMPoint(x, y).matrixTransform(line.getScreenCTM());
          return Math.hypot(bend.x - pointer.x, bend.y - pointer.y) <= 1.5;
        });
      }, pointer, { timeout: 4000 });
    }
    await page.mouse.up();
  };
  await pullSummaryLine();
  await waitForAsync(async id => {
    const data = await window.desk.call("getPlatform");
    const edge = data.workflows.find(item => item.id === id).draft.edges.find(item => item.id === "summary");
    return edge.labelOffset && edge.manualCurve;
  }, routeFlow.id);
  assert.deepEqual(await endpoints(), beforePorts);
  const draggedLine = await summaryLine.getAttribute("d");
  assert.notEqual(draggedLine, originalLine);
  assert.equal(await translationLine.getAttribute("d"), originalBranch);
  assert(await summaryLine.evaluate(() => {
    const { points } = document.querySelector("#workflow-graph")._edgeRoutes.get("summary");
    return points.some(point => point.x > 592 && point.x < 611 && point.y > 281);
  }));
  assert.match(draggedLine, / C/);
  assert.doesNotMatch(draggedLine, / L/);
  assert.equal(await summaryLabel.getAttribute("y"), labelMoved);
  await page.keyboard.press("Control+z");
  assert.equal(await summaryLine.getAttribute("d"), originalLine);
  assert.equal(await translationLine.getAttribute("d"), originalBranch);
  assert.equal(await summaryLabel.getAttribute("y"), labelMoved);
  assert.equal(await summaryLabel.getAttribute("x"), labelX);
  await pullSummaryLine();
  await waitForAsync(async id => {
    const data = await window.desk.call("getPlatform");
    const edge = data.workflows.find(item => item.id === id).draft.edges.find(item => item.id === "summary");
    return edge.labelOffset && edge.manualCurve;
  }, routeFlow.id);
  const savedLine = await summaryLine.getAttribute("d");
  await page.reload();
  await page.locator('[data-view="workflows"]').click();
  await page.locator(`[data-flow="${routeFlow.id}"]`).click();
  assert.equal(await summaryLine.getAttribute("d"), savedLine);
  assert.deepEqual(await endpoints(), beforePorts);
  await page.locator("#auto-layout").click();
  await waitForAsync(async id => {
    const data = await window.desk.call("getPlatform");
    const edge = data.workflows.find(item => item.id === id).draft.edges.find(item => item.id === "summary");
    return !edge.labelOffset && !edge.bendOffset && !edge.manualCurve;
  }, routeFlow.id);
  await page.keyboard.press("Control+z");
  assert.equal(await summaryLine.getAttribute("d"), savedLine);

  const overLine = await summaryLine.evaluate(line => {
    const p = line.getPointAtLength(line.getTotalLength() * .62);
    return new DOMPoint(p.x, p.y).matrixTransform(line.getScreenCTM()).toJSON();
  });
  const textBox = await summaryText.boundingBox();
  assert(textBox);
  const textX = textBox.x + textBox.width / 2, textY = textBox.y + textBox.height / 2;
  await dragEdge(textX, textY, overLine.x - textX, overLine.y - textY);
  const hitLabel = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest("[data-edge-label]")?.dataset.edgeLabel, overLine);
  assert.equal(hitLabel, "summary");
  const overlayLabel = await summaryText.evaluate(text => [text.getAttribute("x"), text.getAttribute("y")]);
  await dragEdge(overLine.x, overLine.y, -16, 44);
  assert.notEqual(await summaryLine.getAttribute("d"), savedLine);
  assert.deepEqual(await summaryText.evaluate(text => [text.getAttribute("x"), text.getAttribute("y")]), overlayLabel);

  const returnLine = page.locator('[data-edge="repeat"] .edge-hit');
  const lane = await returnLine.evaluate(line => {
    const route = document.querySelector("#workflow-graph")._edgeRoutes.get("repeat");
    const [from, to] = route.points.slice(2, 4);
    const x = from.x + (to.x - from.x) * .24;
    const cursor = new DOMPoint(x, from.y).matrixTransform(line.getScreenCTM()).toJSON();
    return { from, to, cursor, direction: from.y < route.center.y ? -1 : 1 };
  });
  await page.mouse.move(lane.cursor.x, lane.cursor.y);
  await page.mouse.down();
  await page.mouse.move(lane.cursor.x, lane.cursor.y + lane.direction * 40, { steps: 9 });
  await page.waitForFunction(() => {
    const { segments } = document.querySelector("#workflow-graph")._edgeRoutes.get("repeat");
    return segments.every(segment => segment.length === 3) && segments.slice(0, -1).every(([, approach, corner], index) => {
      const [departure] = segments[index + 1];
      const ax = corner.x - approach.x, ay = corner.y - approach.y;
      const bx = departure.x - corner.x, by = departure.y - corner.y;
      return ax * bx + ay * by > 0 && Math.abs(ax * by - ay * bx) < Math.hypot(ax, ay) * Math.hypot(bx, by) * 1e-5;
    });
  }, null, { timeout: 4000 });
  await page.mouse.up();
  const distantPointMoved = await returnLine.evaluate((_, { from, to, direction }) => {
    const { points } = document.querySelector("#workflow-graph")._edgeRoutes.get("repeat");
    return points.some(point => point.x > to.x + (from.x - to.x) * .22 &&
      point.x < to.x + (from.x - to.x) * .32 && (point.y - from.y) * direction > 4);
  }, lane);
  assert(distantPointMoved);

  const finishNode = page.locator('[data-node="summarize"] rect');
  const finishBox = await finishNode.boundingBox();
  assert(finishBox);
  const beforeReposition = await summaryLine.getAttribute("d");
  await dragEdge(finishBox.x + finishBox.width / 2, finishBox.y + finishBox.height / 2, 0, 120);
  await page.waitForFunction(previous => document.querySelector('[data-edge="summary"] .edge-hit').getAttribute("d") !== previous, beforeReposition);
  const sibling = await translationLine.getAttribute("d"), repositioned = await summaryLine.getAttribute("d");
  const separatedGrab = await summaryLine.evaluate(line => {
    const route = document.querySelector("#workflow-graph")._edgeRoutes.get("summary");
    for (const point of route.points.slice(6, 18)) {
      const mouse = new DOMPoint(point.x, point.y).matrixTransform(line.getScreenCTM());
      if (document.elementFromPoint(mouse.x, mouse.y)?.closest("[data-edge]")?.dataset.edge === "summary") return mouse.toJSON();
    }
    return null;
  });
  assert(separatedGrab);
  await dragEdge(separatedGrab.x, separatedGrab.y, 14, 42);
  assert.notEqual(await summaryLine.getAttribute("d"), repositioned);
  assert.equal(await translationLine.getAttribute("d"), sibling);
  console.log("PASS whole dragged arrow stays smooth at every corner, overlap, undo and reload");

  const stacked = createWorkflow("", "code");
  stacked.name = "上下连线验收";
  stacked.positions = { start: { x: 40, y: 114 }, end: { x: 510, y: 277 } };
  stacked.nodes = [
    { ...step, id: "verify", name: "补搜并核查创新点", x: 251, y: 98.4 },
    { ...step, id: "report", name: "组装最终报告", x: 250.2, y: 261.6 },
  ];
  stacked.edges = [
    { id: "enter", source: "__start__", target: "verify" },
    { id: "leave", source: "report", target: "__end__" },
  ];
  await page.evaluate(workflow => window.desk.call("saveWorkflow", { workflow }), stacked);
  await page.locator('[data-view="tasks"]').click();
  await page.locator('[data-view="workflows"]').click();
  await page.locator(`[data-flow="${stacked.id}"]`).click();
  const verify = page.locator('[data-port-node="verify"]');
  assert.equal(await verify.count(), 4);
  for (let i = 0; i < 4; i++) await page.locator("#zoom-out").click();
  assert.equal(await page.locator("#zoom-label").textContent(), "60%");
  const verifyBottom = verify.and(page.locator('[data-port="bottom"]'));
  const reportTop = page.locator('[data-port-node="report"][data-port="top"]');
  const reportRight = page.locator('[data-port-node="report"][data-port="right"]');
  const mousePoint = async element => {
    const box = await element.boundingBox();
    assert(box);
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  };
  const dragBetween = async (from, to) => {
    const a = await mousePoint(from), b = await mousePoint(to);
    await dragEdge(a.x, a.y, b.x - a.x, b.y - a.y);
  };
  await dragBetween(verifyBottom, reportTop);
  assert.equal(await page.locator(".graph-edge").count(), 3);
  const stackedEdge = page.locator('.graph-edge:not([data-edge="enter"]):not([data-edge="leave"])');
  const stackedId = await stackedEdge.getAttribute("data-edge");
  const stackedLine = stackedEdge.locator(".edge-hit");
  const stackedPath = await stackedLine.getAttribute("d");
  const stackedSides = () => stackedEdge.evaluate(edge => {
    const { sourceSide, targetSide } = edge.ownerSVGElement._edgeRoutes.get(edge.dataset.edge);
    return [sourceSide, targetSide];
  });
  assert.deepEqual(await stackedSides(), ["bottom", "top"]);
  await page.screenshot({ path: "artifacts/workflow-stacked-60.png" });
  for (let i = 0; i < 4; i++) await page.locator("#zoom-in").click();
  await page.screenshot({ path: "artifacts/workflow-stacked-100.png" });
  const selectStackedLine = async () => {
    const mid = await stackedLine.evaluate(line => {
      const point = line.getPointAtLength(line.getTotalLength() / 2);
      return new DOMPoint(point.x, point.y).matrixTransform(line.getScreenCTM()).toJSON();
    });
    await page.mouse.click(mid.x, mid.y);
  };
  const startEndpointDrag = async end => {
    const at = await stackedLine.evaluate((line, end) => {
      const matrix = line.getScreenCTM();
      const length = line.getTotalLength();
      const inset = Math.min(9 / matrix.a, length * .2);
      const point = line.getPointAtLength(end === "source" ? inset : length - inset);
      return new DOMPoint(point.x, point.y).matrixTransform(matrix).toJSON();
    }, end);
    await page.mouse.move(at.x, at.y);
    await page.mouse.down();
  };
  const moveToPort = async port => {
    const at = await mousePoint(port);
    await page.mouse.move(at.x, at.y, { steps: 8 });
    assert.equal(await stackedEdge.count(), 0);
    assert.equal(await page.locator(".edge-draft").getAttribute("marker-end"), "url(#flow-arrow)");
    assert.equal(await port.and(page.locator(".connecting-port")).count(), 1);
  };
  assert.equal(await page.locator(".graph-edge.selected, [data-edge-end]").count(), 0);
  await startEndpointDrag("target");
  await moveToPort(reportRight);
  await page.keyboard.press("Escape");
  await page.mouse.up();
  assert.equal(await stackedLine.getAttribute("d"), stackedPath);
  assert.equal(await page.locator(".edge-draft").count(), 0);
  const blank = await page.locator("#graph-canvas").boundingBox();
  await startEndpointDrag("target");
  await page.mouse.move(blank.x + 15, blank.y + 20, { steps: 6 });
  assert.equal(await stackedEdge.count(), 0);
  await page.mouse.up();
  assert.equal(await stackedLine.getAttribute("d"), stackedPath);
  await startEndpointDrag("target");
  await moveToPort(reportRight);
  await page.mouse.up();
  assert.deepEqual(await stackedSides(), ["bottom", "right"]);
  await waitForAsync(async ({ id, edgeId }) => {
    const { workflows } = await window.desk.call("getPlatform");
    return workflows.find(item => item.id === id).draft.edges.find(item => item.id === edgeId)?.targetSide === "right";
  }, { id: stacked.id, edgeId: stackedId });
  await startEndpointDrag("source");
  await moveToPort(verify.and(page.locator('[data-port="left"]')));
  await page.mouse.up();
  assert.deepEqual(await stackedSides(), ["left", "right"]);
  await page.keyboard.press("Control+z");
  assert.deepEqual(await stackedSides(), ["bottom", "right"]);
  await page.reload();
  await page.locator('[data-view="workflows"]').click();
  await page.locator(`[data-flow="${stacked.id}"]`).click();
  assert.deepEqual(await stackedSides(), ["bottom", "right"]);
  await selectStackedLine();
  await page.locator("#edge-reset-route").click();
  assert.equal(await stackedLine.getAttribute("d"), stackedPath);
  await page.locator("#graph-canvas").focus();
  await page.keyboard.press("Control+z");
  assert.deepEqual(await stackedSides(), ["bottom", "right"]);
  assert.equal(await page.locator("[data-edge-end]").count(), 0);
  console.log("PASS four ports, vertical connection at 60%, direct endpoint drag and cancel, reconnection of both ends, reload, reset and undo");

  const styleFlow = createWorkflow("", "code");
  styleFlow.name = "连线风格验收";
  styleFlow.positions = { start: { x: 24, y: 161 }, end: { x: 810, y: 161 } };
  styleFlow.nodes = [{ ...step, id: "left_step", x: 185, y: 145 },
    { ...step, id: "right_step", x: 535, y: 145 }];
  styleFlow.edges = [
    { id: "style-start", source: "__start__", target: "left_step", autoRoute: true },
    { id: "style-main", source: "left_step", target: "right_step", autoRoute: true },
    { id: "style-end", source: "right_step", target: "__end__", autoRoute: true },
  ];
  await page.evaluate(workflow => window.desk.call("saveWorkflow", { workflow }), styleFlow);
  await page.locator("#back-workflows").click();
  await page.locator(`[data-workflow="${styleFlow.id}"]`).click();
  const styleLine = page.locator('[data-edge="style-main"] .edge-hit');
  const pointOnStyledLine = (shape = styleLine) => shape.evaluate(line => {
    const point = line.getPointAtLength(line.getTotalLength() / 2);
    return new DOMPoint(point.x, point.y).matrixTransform(line.getScreenCTM()).toJSON();
  });
  const openStyles = async () => {
    const at = await pointOnStyledLine();
    await page.mouse.click(at.x, at.y, { button: "right" });
  };
  await openStyles();
  const styles = page.getByRole("menu", { name: "线条风格" });
  await styles.getByRole("menuitemradio", { name: "直角" }).click();
  const styleStart = await styleLine.getAttribute("d");
  const pull = await pointOnStyledLine();
  await dragEdge(pull.x, pull.y, 0, 40);
  const rightAngles = await styleLine.getAttribute("d");
  assert.notEqual(rightAngles, styleStart);
  assert.doesNotMatch(rightAngles, / C/);
  assert.equal((rightAngles.match(/ L/g) || []).length, 5);
  await openStyles();
  assert.equal(await styles.getByRole("menuitemradio", { name: "直角" }).getAttribute("aria-checked"), "true");
  await styles.getByRole("menuitemradio", { name: "曲线" }).click();
  assert.match(await styleLine.getAttribute("d"), / C/);
  await waitForAsync(async id => {
    const { workflows } = await window.desk.call("getPlatform");
    const { edges } = workflows.find(item => item.id === id).draft;
    const styled = edges.find(edge => edge.id === "style-main");
    return styled.lineStyle === "curve" && styled.manualPolyline && edges.filter(edge => edge.lineStyle).length === 1;
  }, styleFlow.id);
  await page.reload();
  await page.locator('[data-view="workflows"]').click();
  await page.locator(`[data-flow="${styleFlow.id}"]`).click();
  assert.match(await styleLine.getAttribute("d"), / C/);
  const toggleLine = async id => {
    const at = await pointOnStyledLine(page.locator(`[data-edge="${id}"] .edge-hit`));
    await page.keyboard.down("Control");
    try { await page.mouse.click(at.x, at.y); }
    finally { await page.keyboard.up("Control"); }
  };
  const selectedLines = () => page.locator(".graph-edge.selected").evaluateAll(items => items.map(item => item.dataset.edge));
  await toggleLine("style-main");
  await toggleLine("style-end");
  assert.deepEqual(await selectedLines(), ["style-main", "style-end"]);
  await toggleLine("style-end");
  assert.deepEqual(await selectedLines(), ["style-main"]);
  await toggleLine("style-end");
  await openStyles();
  await styles.getByRole("menuitemradio", { name: "直角" }).click();
  const savedStyles = async expected => waitForAsync(async ({ id, expected }) => {
    const { workflows } = await window.desk.call("getPlatform");
    const names = workflows.find(item => item.id === id).draft.edges.map(edge => edge.lineStyle || null);
    return JSON.stringify(names) === JSON.stringify(expected);
  }, { id: styleFlow.id, expected });
  await savedStyles([null, "orthogonal", "orthogonal"]);
  await page.keyboard.press("Control+z");
  await savedStyles([null, "curve", null]);
  await page.keyboard.press("Control+a");
  assert.deepEqual(await selectedLines(), ["style-start", "style-main", "style-end"]);
  await openStyles();
  await styles.getByRole("menuitemradio", { name: "曲线" }).click();
  await savedStyles(["curve", "curve", "curve"]);
  await openStyles();
  await styles.getByRole("menuitem", { name: "恢复自动走线" }).click();
  await waitForAsync(async id => {
    const { workflows } = await window.desk.call("getPlatform");
    return workflows.find(item => item.id === id).draft.edges.every(edge => edge.autoRoute && !edge.manualCurve && !edge.manualPolyline && edge.lineStyle === "curve");
  }, styleFlow.id);
  console.log("PASS line styles, segment drag, reload, Ctrl-click and Ctrl+A batch editing, single undo and automatic reset");

  const compact = paperAnalysisWorkflow({ agentId: "dsh", script: "fixture.py", zotero: "fixture",
    translation: "fixture", pdfPython: "python", defaultCwd: home });
  await page.evaluate(workflow => window.desk.call("saveWorkflow", { workflow }), compact);
  await page.locator('[data-view="tasks"]').click();
  await page.locator('[data-view="workflows"]').click();
  await page.locator(`[data-flow="${compact.id}"]`).click();
  await page.locator("#zoom-out").click();
  await page.locator("#auto-layout").click();
  await page.waitForFunction(() => !document.querySelector("#auto-layout").disabled);
  for (let i = 0; i < 10 && await page.locator("#zoom-label").textContent() !== "50%"; i++) await page.locator("#zoom-out").click();
  assert.equal(await page.locator("#zoom-label").textContent(), "50%");
  const fit = await page.locator("#graph-canvas").evaluate(canvas => {
    const corners = [...canvas.querySelectorAll(".node-handle")].map(handle => handle.getBoundingClientRect());
    const view = canvas.getBoundingClientRect();
    const ports = [];
    for (const line of canvas.querySelectorAll(".edge-hit")) {
      for (const p of [line.getPointAtLength(0), line.getPointAtLength(line.getTotalLength())])
        ports.push(p.x.toFixed(2) + "/" + p.y.toFixed(2));
    }
    return { count: canvas.querySelectorAll(".graph-node").length, ports: ports.length,
      unique: new Set(ports).size, fits: corners.every(r => r.left >= view.left && r.right <= view.right &&
        r.top >= view.top && r.bottom <= view.bottom),
      scrolls: canvas.scrollWidth > canvas.clientWidth || canvas.scrollHeight > canvas.clientHeight };
  });
  const portCount = compact.edges.length * 2;
  const visibleNodeCount = compact.nodes.length + 2; // The canvas adds Start and End.
  assert.deepEqual(fit, { count: visibleNodeCount, ports: portCount, unique: portCount, fits: true, scrolls: false });
  const contentCenter = await page.locator("#graph-canvas").evaluate(canvas => {
    const view = canvas.getBoundingClientRect();
    const rects = [...canvas.querySelectorAll(".graph-node > rect, .edge-line, .graph-edge-label text")].map(item => item.getBoundingClientRect());
    const midpoint = (low, high) => (Math.min(...rects.map(r => r[low])) + Math.max(...rects.map(r => r[high]))) / 2;
    return { x: Math.abs(midpoint("left", "right") - view.left - canvas.clientWidth / 2),
      y: Math.abs(midpoint("top", "bottom") - view.top - canvas.clientHeight / 2) };
  });
  assert(contentCenter.x < 12 && contentCenter.y < 12, "the whole diagram should be centered when it fits");
  for (let i = 0; i < 10; i++) await page.locator("#zoom-in").click();
  const graphCanvas = page.locator("#graph-canvas");
  const didScroll = await graphCanvas.evaluate(canvas => {
    canvas.scrollBy(-65, 35);
    return canvas.scrollWidth > canvas.clientWidth || canvas.scrollHeight > canvas.clientHeight;
  });
  assert(didScroll);
  const graphCenter = () => graphCanvas.evaluate(canvas => {
    const rect = canvas.getBoundingClientRect();
    const { x, y } = new DOMPoint(rect.left + canvas.clientWidth / 2, rect.top + canvas.clientHeight / 2)
      .matrixTransform(canvas.querySelector("svg").getScreenCTM().inverse());
    return { x, y };
  });
  const centerBefore = await graphCenter();
  await page.locator("#zoom-out").click();
  const toolbarCenter = await graphCenter();
  assert(Math.hypot(toolbarCenter.x - centerBefore.x, toolbarCenter.y - centerBefore.y) < 1.5);
  const paperCanvas = await graphCanvas.boundingBox();
  await page.mouse.move(paperCanvas.x + 15, paperCanvas.y + 20);
  await page.keyboard.down("Control");
  try {
    await page.mouse.wheel(0, -120);
    await page.waitForFunction(() => document.querySelector("#zoom-label").textContent === "150%");
  } finally { await page.keyboard.up("Control"); }
  const wheelCenter = await graphCenter();
  assert(Math.hypot(wheelCenter.x - centerBefore.x, wheelCenter.y - centerBefore.y) < 1.5);
  console.log("PASS 50% shows all paper nodes with distinct ports, and toolbar and off-center wheel zoom preserve the viewport center");

  assert.deepEqual(await page.locator(".sidebar nav [data-view]").evaluateAll(buttons => buttons.map(button => button.dataset.view)), [
    "overview", "tasks", "inbox", "history", "workspaces", "workflows", "agents", "tools", "connections",
  ]);
  await page.locator('[data-view="workspaces"]').click();
  await page.waitForFunction(() => document.querySelector("#workspace-count")?.textContent === "0 个已登记工作区");
  assert.equal(await page.getByText("可登记目录", { exact: true }).count(), 0);
  await page.locator("#workspace-add").click();
  assert.equal(await page.locator("#workspace-remove").isVisible(), false);
  await page.locator("#workspace-name").fill("本机项目");
  await page.locator("#workspace-directory").fill(home);
  await page.locator("#workspace-editor button[type=submit]").click();
  await page.waitForFunction(() => document.querySelector("#workspace-count")?.textContent === "1 个已登记工作区");
  const workspace = page.locator("#workspace-rows .workspace-row").filter({ hasText: "本机项目" });
  assert.match(await workspace.innerText(), /每日笔记整理/);
  assert.deepEqual(await workspace.getByRole("button").allTextContents(), ["编辑"]);
  await workspace.getByRole("button", { name: "编辑", exact: true }).click();
  assert.equal(await page.locator("#workspace-open").isVisible(), true);
  await page.locator("#workspace-name").fill("已改名的本机项目");
  await page.locator("#workspace-editor button[type=submit]").click();
  await workspace.getByText("已改名的本机项目", { exact: true }).waitFor();
  await page.locator('[data-view="workflows"]').click();
  const workspacePickerWorkflow = page.locator(`[data-workflow="${initialFlow.id}"]`);
  const returnToWorkflowList = page.locator("#back-workflows");
  await workspacePickerWorkflow.or(returnToWorkflowList).first().waitFor();
  if (await returnToWorkflowList.isVisible()) await returnToWorkflowList.click();
  await workspacePickerWorkflow.click();
  // The earlier live-monitor fixture is still running. Leave its read-only graph to open the test form.
  await page.locator("#watch-run").selectOption("");
  await page.locator("#run-workflow").click();
  await page.locator('[data-workspace-input="flow-run-cwd"]').click();
  await page.locator("dialog").getByRole("button", { name: "选择", exact: true }).click();
  await page.waitForFunction(cwd => document.querySelector("#flow-run-cwd")?.value === cwd, home);
  await page.locator("#close-flow-drawer").click();
  await page.locator('[data-view="tasks"]').click();
  await page.locator('[data-edit-task="每日笔记整理"]').click();
  await page.locator("#task-workspace-picker").click();
  await page.locator("dialog").getByRole("button", { name: "选择", exact: true }).click();
  await page.waitForFunction(cwd => document.querySelector("#task-cwd")?.value === cwd, home);
  const workflowReference = { ...createWorkflow("", "code"), name: "工作区引用验收", cwd: home };
  await page.evaluate(async workflow => {
    const { revision } = await window.desk.call("getPlatform");
    await window.desk.call("saveWorkflow", { revision, workflow });
  }, workflowReference);
  await page.locator('[data-view="workspaces"]').click();
  assert.doesNotMatch(await workspace.innerText(), /工作区引用验收/);
  await workspace.getByRole("button", { name: "编辑", exact: true }).click();
  await page.locator("#workspace-remove").click();
  assert.match(await page.locator("#app-confirm-message").innerText(), /每日笔记整理/);
  assert.match(await page.locator("#app-confirm-message").innerText(), /工作流 · 工作区引用验收/);
  await page.locator("[data-confirm-accept]").click();
  await page.waitForFunction(() => document.querySelector("#workspace-count")?.textContent === "0 个已登记工作区");
  console.log("PASS workspace management, reference preview, and saved workspace selection in workflows and tasks");

  const portableFlow = { ...createWorkflow("", "code"), name: "单文件流程验收" };
  const packageFolder = path.join(home, "workflow-imports");
  await mkdir(packageFolder, { recursive: true });
  await writeFile(path.join(packageFolder, "验收.autoloop-workflow"), JSON.stringify({
    format: "autoloop.workflow", schemaVersion: 1, root: portableFlow.id, workflows: [portableFlow], assets: [], dependencies: [],
  }));
  await page.locator('[data-view="workflows"]').click();
  const importButton = page.locator("#workflow-import");
  const backFromFlow = page.locator("#back-workflows");
  await importButton.or(backFromFlow).first().waitFor();
  if (await backFromFlow.isVisible()) await backFromFlow.click();
  const imported = page.locator(`[data-workflow="${portableFlow.id}"]`);
  await imported.waitFor();
  assert.equal(await page.locator(`[data-toggle-flow="${portableFlow.id}"]`).getAttribute("aria-checked"), "false");
  await importButton.click();
  await page.locator("#workflow-package-dialog").getByText("已导入草稿", { exact: true }).waitFor();
  await page.locator("#workflow-package-dialog").getByRole("button", { name: "打开草稿" }).click();
  await page.waitForFunction(name => document.querySelector("#workflow-name")?.value === name, portableFlow.name);
  assert.equal(await page.locator("#node-kind, #add-edge").count(), 0);
  const exported = path.join(home, "验收导出.autoloop-workflow");
  await desktop.evaluate(({ dialog }, target) => {
    globalThis.packageSaveDialog = dialog.showSaveDialog;
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: target });
  }, exported);
  try {
    await page.locator(".graph-toolbar").getByRole("button", { name: "导出工作流" }).click();
    for (let attempt = 0; attempt < 50 && !existsSync(exported); attempt++) await page.waitForTimeout(100);
    assert.equal(JSON.parse(await readFile(exported, "utf8")).root, portableFlow.id);
  } finally {
    await desktop.evaluate(({ dialog }) => { dialog.showSaveDialog = globalThis.packageSaveDialog; });
  }
  await page.locator('[data-view="settings"]').click();
  await page.locator("#open-storage").click();
  await page.locator("#clear-storage-cache:enabled").waitFor();
  assert.match(await page.locator('[data-bytes="runs"]').innerText(), /B$/);
  await page.locator("#clear-storage-cache").click();
  await page.locator("#storage-notice").getByText(/再次启动应用时清理剩余桌面缓存/).waitFor();
  console.log("PASS automatic workflow draft import, native export and storage cleanup");

  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await page.waitForFunction(
    () =>
      document.querySelector("#connection-text")?.textContent ===
      "调度服务离线",
    { timeout: 15000 },
  );
  await page.locator('[data-view="tasks"]').click();
  assert(await page.locator("#run-task").isDisabled());
  await page.locator("#add-item").click();
  await page.locator("#task-name").fill("离线草稿");
  await page.locator("#task-cwd").fill(home);
  await page.locator(".cm-content").fill("恢复连接后手动执行。");
  await page.locator("#save-task").click();
  await page.waitForFunction(
    () =>
      document.querySelector("#delete-task") && !document.querySelector("#task-name").readOnly &&
      document.querySelector("#dirty-indicator")?.hidden,
  );
  assert(
    JSON.parse(await readFile(ruleFile)).rules.some(
      (rule) => rule.name === "离线草稿",
    ),
  );
  assert.deepEqual(errors, []);
  console.log(
    "PASS offline status, disabled execution and offline task saving",
  );
  if (process.platform === "win32") {
    assert.equal(await desktop.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0];
      window.close();
      return window.isVisible();
    }), false);
    assert.equal(await desktop.evaluate(({ app, BrowserWindow }) => {
      app.emit("second-instance", {}, ["electron", "."], process.cwd(), {});
      return BrowserWindow.getAllWindows()[0].isVisible();
    }), true);
    console.log("PASS closing to tray keeps the desktop active and allows reopening the window");
  }
  console.log("PASS Electron interface checks; no model calls");
} catch (error) {
  if (page)
    await page.screenshot({ path: "artifacts/failure.png" }).catch(() => {});
  throw error;
} finally {
  releaseState();
  if (desktop) await desktop.close();
  server.closeAllConnections();
  if (server.listening) await new Promise((resolve) => server.close(resolve));
  await rm(home, {
    recursive: true,
    force: true,
    maxRetries: 5,
    retryDelay: 200,
  });
}
