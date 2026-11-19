import { setPageContent } from "./page.js";
import { tools, toolEnabled } from "../shared/tools.mjs";

export async function mountTools({ call, icon, toast }) {
  setPageContent('<article class="document platform-document tools-document"><h1>工具</h1><div class="external-list" id="tool-list"></div></article>');
  const list = document.querySelector("#tool-list");
  const previews = new Map();
  let busy = false;
  let config;
  try { config = await call("getPlatform"); }
  catch (error) { list.textContent = error.message; return; }

  function render() {
    if (!list.isConnected) return;
    list.innerHTML = tools.map(tool => `<section class="external-item" data-tool="${tool.id}">
      <div class="external-row tool-row">
        <span class="external-mark">${icon(tool.icon)}</span>
        <div class="external-copy"><span class="external-name">${tool.name}</span><span class="external-status">${tool.description}</span></div>
        <button class="button" data-preview="${tool.id}" ${!toolEnabled(config, tool.id) || busy ? "disabled" : ""}>${tool.id === "desktop_capture" ? "试截主屏" : "试用"}</button>
        <button class="connection-switch" role="switch" aria-label="启用${tool.name}" aria-checked="${toolEnabled(config, tool.id)}" data-tool-enabled="${tool.id}" ${busy ? "disabled" : ""}><span></span></button>
      </div><div class="tool-preview" hidden></div>
    </section>`).join("");
    list.querySelectorAll("[data-tool]").forEach(row => {
      const id = row.dataset.tool;
      const output = previews.get(id);
      const preview = row.querySelector(".tool-preview");
      if (output) {
        preview.hidden = false;
        if (output.image) {
          const image = document.createElement("img");
          image.alt = "主屏截图预览";
          image.src = `data:image/jpeg;base64,${output.image}`;
          preview.append(image);
        } else preview.textContent = output.text;
      }
      row.querySelector("[data-tool-enabled]").onclick = () => update(async () => {
        config = await call("saveTool", { id, enabled: !toolEnabled(config, id), revision: config.revision });
        if (!toolEnabled(config, id)) previews.delete(id);
      });
      row.querySelector("[data-preview]").onclick = () => update(async () => { previews.set(id, await call("previewTool", { id })); });
    });
  }
  async function update(action) {
    if (busy) return;
    busy = true;
    render();
    try { await action(); }
    catch (error) { toast(error.message, true); }
    finally { busy = false; render(); }
  }
  render();
}
