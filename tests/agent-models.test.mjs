import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readAgentModels } from "../backend/agent-models.mjs";
import { DeskService } from "../backend/service.mjs";
import { executeAgent } from "../runtime/agent-call.mjs";

async function fixture(t) {
  const home = await mkdtemp(path.join(tmpdir(), "autoloop-models-test-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const write = async (name, content) => { const file = path.join(home, name); await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, content); return file; };
  return { home, write, read: (id, environment = {}) => readAgentModels(id, { home, environment }) };
}

test("Claude model choices read the configured directory, deduplicate IDs and expose no credentials", async t => {
  const f = await fixture(t);
  const source = JSON.stringify({ model: "custom/one", modelPicker: { options: [{ model: "custom/one", label: "模型一" }, { model: "custom/two", label: "模型二" }, { model: "bad\nmodel" }] }, modelSettings: { "custom/two": { token: "PRIVATE-SETTING" } }, env: { ANTHROPIC_DEFAULT_OPUS_MODEL: "custom/two", ANTHROPIC_DEFAULT_SONNET_MODEL: "custom/three", ANTHROPIC_AUTH_TOKEN: "PRIVATE-TOKEN" } });
  const file = await f.write("custom/settings.json", "\uFEFF" + source);
  await f.write(".claude/settings.json", '{"model":"wrong/home"}');
  const result = await f.read("claude", { CLAUDE_CONFIG_DIR: path.join(f.home, "custom") });
  assert.deepEqual(result.models, [{ id: "custom/one", label: "模型一" }, { id: "custom/two", label: "模型二" }, { id: "custom/three", label: "custom/three" }]);
  assert.equal(result.defaultModel, "custom/one");
  assert(!JSON.stringify(result).includes("PRIVATE"));
  assert.equal(await readFile(file, "utf8"), "\uFEFF" + source);
});

test("Codex uses its explicit catalog, filters hidden entries and reads the active profile without stale cache models", async t => {
  const f = await fixture(t);
  await f.write("custom/config.toml", 'model = "first"\nmodel_catalog_json = "catalog.json"\nprofile = "work"\n[profiles.work]\nmodel = "second"\n[model_providers.gateway]\nexperimental_bearer_token = "PRIVATE-TOKEN"\n');
  await f.write("custom/catalog.json", JSON.stringify({ models: [{ slug: "first", display_name: "第一模型", visibility: "list", base_instructions: "PRIVATE-INSTRUCTIONS" }, { slug: "second", display_name: "第二模型" }, { slug: "review", visibility: "hide" }] }));
  await f.write("custom/models_cache.json", '{"models":[{"slug":"stale"}]}');
  const result = await f.read("codex", { CODEX_HOME: path.join(f.home, "custom") });
  assert.deepEqual(result.models, [{ id: "first", label: "第一模型" }, { id: "second", label: "第二模型" }]);
  assert.equal(result.defaultModel, "second"); assert(!JSON.stringify(result).includes("PRIVATE"));
  await f.write("custom/catalog.json", "broken PRIVATE-CATALOG");
  const fallback = await f.read("codex", { CODEX_HOME: path.join(f.home, "custom") });
  assert(fallback.models.some(model => model.id === "stale"));
  assert.equal(fallback.error, "部分模型配置无法读取"); assert(!JSON.stringify(fallback).includes("PRIVATE"));
});

test("Harness combines headless provider configuration and shared overrides with unambiguous provider/model identities", async t => {
  const f = await fixture(t);
  await f.write("custom/profiles/headless/cordis.patch.yml", '- id: llm-pi-ai\n  config:\n    providers:\n      route:\n        displayName: 本机\n        apiKey: PRIVATE-TOKEN\n        models:\n          - {id: group/deepseek, name: 模型一}\n      other:\n        models: ["group/deepseek"]\n- id: agent-default-model\n  config: {provider: route, model: group/deepseek}\n- id: llm-pi-ai\n  disabled: true\n  config: {providers: {disabled: {models: [hidden]}}}\n');
  await f.write("custom/settings.yaml", 'llm-pi-ai:\n  providers:\n    route:\n      models:\n        - {id: codex/new, name: 新模型}\n');
  const result = await f.read("dsh", { DSH_HOME: path.join(f.home, "custom") });
  assert.deepEqual(result.models, [{ id: "route/codex/new", label: "新模型 · 本机" }, { id: "other/group/deepseek", label: "group/deepseek · other" }]);
  assert.equal(result.defaultModel, "route/group/deepseek"); assert(!JSON.stringify(result).includes("PRIVATE"));
});

test("missing or malformed model configuration degrades safely without exposing file contents or writing configuration", async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.read("claude"), { models: [], defaultModel: "", hasConfiguration: false, error: "" });
  await f.write(".dsh/settings.yaml", "PRIVATE-TOKEN: [broken");
  await f.write(".codex/config.toml", 'token = "PRIVATE-TOKEN"\nbroken=[');
  assert.equal((await f.read("dsh")).error, "部分模型配置无法读取");
  assert.equal((await f.read("codex")).error, "部分模型配置无法读取");
  assert(!JSON.stringify(await f.read("dsh")).includes("PRIVATE"));
  await f.write(".claude/settings.json", " ".repeat(8 * 1024 * 1024 + 1));
  assert.equal((await f.read("claude")).error, "部分模型配置无法读取");
  await assert.rejects(() => f.read("../outside"), /未知 Agent/);
});

test("saving an Agent keeps a valid model, clears a removed model and preserves the choice during read errors", async t => {
  const f = await fixture(t);
  await f.write("rules.json", JSON.stringify({ agents: {}, rules: [] }));
  const configPath = ".dsh/settings.yaml";
  const config = await f.write(configPath, "providers: {gateway: {models: [group/deepseek]}}");
  const desk = new DeskService({ home: f.home });
  desk.agentModels = ({ id }) => f.read(id);
  const modelId = "gateway/group/deepseek";
  const settings = await desk.getPlatform();
  const { enabled, program } = settings.agents.find(agent => agent.id === "dsh");
  const saveModel = async model => {
    const updated = await desk.saveExternal({ id: "dsh", enabled, program, timeout: 60, model });
    return updated.agents.find(agent => agent.id === "dsh").model;
  };

  assert.equal(await saveModel("gateway/never-existed"), "");
  assert.equal(await saveModel(modelId), modelId);
  assert.equal(await saveModel("gateway/never-existed"), modelId);
  await f.write(configPath, "providers: [");
  assert.equal(await saveModel(modelId), modelId);
  assert.equal(await saveModel("gateway/never-existed"), modelId);
  await rm(config);
  assert.equal(await saveModel(modelId), modelId);
  await f.write(configPath, "providers: {gateway: {models: [group/replacement]}}");
  assert.equal(await saveModel(modelId), "");
  assert.equal(await saveModel("gateway/group/replacement"), "gateway/group/replacement");
});

test("Harness selected model is applied through an isolated patch and removed after success, resume, failure and spawn error", async t => {
  const f = await fixture(t);
  await f.write("plugins/dsh/agent.ts", 'export default {command:turn=>["dsh","headless","--permission-mode",turn.access,"--approval-policy","never",...(turn.resume?["--session-id",turn.resume]:[]),turn.prompt],read:stdout=>stdout.trim()?JSON.parse(stdout):{}};');
  const script = await f.write("fake.mjs", `import {readFileSync,writeFileSync} from 'node:fs';const args=process.argv.slice(2);const file=args[args.indexOf('--patch')+1];let input='';for await(const block of process.stdin)input+=block;writeFileSync('invocation.json',JSON.stringify({args,patch:JSON.parse(readFileSync(file,'utf8')),file,input}));if(input.includes('fail'))process.exit(1);console.log(JSON.stringify({text:'done',session:'resumed'}));`);
  const agent = { id: "dsh", enabled: true, installed: true, access: "read", timeout: 1, model: "gateway/group/deepseek", launch: { executable: process.execPath, args: [script] } };
  const job = { agent, core: f.home, cwd: f.home, prompt: "work", cacheFile: path.join(f.home, "cache.json") };
  for (const resume of [false, true]) {
    if (resume) await f.write("cache.json", '{"session":"previous-session"}');
    assert.equal((await executeAgent(job)).text, "done");
    const invocation = JSON.parse(await readFile(path.join(f.home, "invocation.json")));
    assert.equal(invocation.args[0], "headless");
    assert.deepEqual(invocation.patch, [{ id: "agent-default-model", config: { provider: "gateway", model: "group/deepseek" } }]);
    assert(invocation.args.includes("read") && invocation.args.includes("never"));
    assert.equal(invocation.args.includes("--session-id"), resume);
    assert.equal(invocation.input, "work");
    assert(!existsSync(path.dirname(invocation.file)), "temporary patch is removed after completion");
  }
  await assert.rejects(() => executeAgent({ ...job, cacheFile: null, prompt: "fail" }), /退出码/);
  assert(!existsSync(path.dirname(JSON.parse(await readFile(path.join(f.home, "invocation.json"))).file)));
  await assert.rejects(() => executeAgent({ ...job, cacheFile: null, agent: { ...agent, model: "unqualified" } }), /提供方/);
  const defaults = await f.write("defaults.mjs", "console.log(JSON.stringify({text:process.argv.includes('--patch')?'wrong':'default'}));");
  assert.equal((await executeAgent({ ...job, cacheFile: null, agent: { ...agent, model: "", launch: { executable: process.execPath, args: [defaults] } } })).text, "default");
  await assert.rejects(() => executeAgent({ ...job, cacheFile: null, agent: { ...agent, launch: { executable: path.join(f.home, "missing.exe"), args: [] } } }), /ENOENT/);
});

test("installed Claude and Codex adapters pass selected models as CLI arguments", async () => {
  const core = process.env.AUTOLOOP_DESK_CORE || path.resolve(import.meta.dirname, "../core");
  for (const id of ["claude", "codex"]) {
    const adapter = (await import(pathToFileURL(path.join(core, "plugins", id, "agent.ts")).href)).default;
    const args = adapter.command({ program: "test", prompt: "test", cwd: "C:/test", access: "read", model: "custom/chosen", session: "test-session" });
    assert(args.includes("custom/chosen"));
  }
});
