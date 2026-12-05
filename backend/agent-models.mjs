import { open } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { parseDocument } from "yaml";

const text = value => typeof value === "string" && value.trim().length <= 200 && !/[\x00-\x1f\x7f]/.test(value) ? value.trim() : "";

// Read only model metadata. Never return the parsed configuration or parser errors,
// which may contain credentials or source excerpts.
export async function readAgentModels(id, { home = homedir(), environment = process.env } = {}) {
  if (!["claude", "codex", "dsh"].includes(id)) throw new Error("未知 Agent");
  const variable = { claude: "CLAUDE_CONFIG_DIR", codex: "CODEX_HOME", dsh: "DSH_HOME" }[id];
  const directory = path.isAbsolute(environment[variable] || "") ? environment[variable] : path.join(home, `.${id === "claude" ? "claude" : id}`);
  const models = new Map(); let defaultModel = "", unreadable = false, hasConfiguration = false;
  const add = (value, label) => {
    const model = text(value); if (!model || models.size >= 1000) return;
    models.set(model, { id: model, label: typeof label === "string" && label.trim() ? label.trim().slice(0, 500) : model });
  };
  async function read(file, parser) {
    let handle;
    try {
      handle = await open(file, "r");
      const info = await handle.stat();
      if (!info.isFile() || info.size > 8 * 1024 * 1024) throw new Error("Invalid model configuration");
      const config = parser((await handle.readFile("utf8")).replace(/^\uFEFF/, ""));
      if (config && typeof config === "object") hasConfiguration = true;
      return config;
    } catch (error) { if (error.code !== "ENOENT") unreadable = true; return null; }
    finally { await handle?.close(); }
  }
  const yaml = source => {
    const document = parseDocument(source, { logLevel: "silent" });
    if (document.errors.length) throw new Error("Invalid model configuration");
    return document.toJS({ maxAliasCount: 50 });
  };
  if (id === "claude") {
    const config = await read(path.join(directory, "settings.json"), JSON.parse);
    for (const item of Array.isArray(config?.modelPicker?.options) ? config.modelPicker.options : []) add(item?.model, item?.label);
    for (const model of Object.keys(config?.modelSettings || {})) if (!models.has(model)) add(model);
    for (const key of ["ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_SMALL_FAST_MODEL"]) {
      const model = text(config?.env?.[key]); if (!models.has(model)) add(model);
    }
    defaultModel = text(config?.model);
    if (!models.has(defaultModel)) add(defaultModel);
  } else if (id === "codex") {
    const config = await read(path.join(directory, "config.toml"), parseToml);
    const profile = config?.profiles?.[config?.profile];
    defaultModel = text(profile?.model) || text(config?.model);
    const catalogPath = text(config?.model_catalog_json);
    let catalog = catalogPath ? await read(path.resolve(directory, catalogPath), JSON.parse) : null;
    if (!Array.isArray(catalog?.models)) catalog = await read(path.join(directory, "models_cache.json"), JSON.parse);
    const hidden = new Set();
    for (const item of Array.isArray(catalog?.models) ? catalog.models : []) {
      if (item?.visibility && item.visibility !== "list") { hidden.add(item.slug); continue; }
      add(item?.slug, item?.display_name);
    }
    for (const item of Object.values(config?.profiles || {})) if (!models.has(item?.model) && !hidden.has(item?.model)) add(item?.model);
    if (!models.has(defaultModel) && !hidden.has(defaultModel)) add(defaultModel);
  } else {
    const providers = new Map();
    function settings(config) {
      for (const [name, provider] of Object.entries(config?.["llm-pi-ai"]?.providers || config?.providers || {})) {
        if (provider && typeof provider === "object") providers.set(name, { ...providers.get(name), ...provider });
      }
      const selection = config?.["agent-default-model"];
      if (text(selection?.provider) && text(selection?.model)) defaultModel = `${selection.provider}/${selection.model}`;
    }
    function patches(entries) {
      if (!Array.isArray(entries)) return;
      for (const entry of entries) {
        if (!entry || entry.disabled) continue;
        if (entry.id === "llm-pi-ai" || entry.name === "@deepseek-ai/dsh-llm-pi-ai") settings(entry.config);
        if (entry.id === "agent-default-model") settings({ "agent-default-model": entry.config });
        patches(entry.insert);
      }
    }
    settings(await read(path.join(directory, "config.yaml"), yaml));
    patches(await read(path.join(directory, "profiles/headless/cordis.patch.yml"), yaml));
    settings(await read(path.join(directory, "settings.yaml"), yaml));
    for (const [providerId, provider] of providers) {
      if (!text(providerId) || providerId.includes("/")) continue;
      for (const item of Array.isArray(provider.models) ? provider.models : []) {
        const model = text(typeof item === "string" ? item : item?.id);
        if (model) add(`${providerId}/${model}`, `${text(item?.name) || model} · ${text(provider.displayName) || providerId}`);
      }
    }
  }
  return { models: [...models.values()], defaultModel, hasConfiguration, error: unreadable ? "部分模型配置无法读取" : "" };
}
