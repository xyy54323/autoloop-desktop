import { setPageContent } from "./page.js";
import { tools, toolEnabled } from "../shared/tools.mjs";

export async function mountTools({ call, icon, toast }) {
  setPageContent('<article class="document platform-document tools-document"><h1>工具</h1><div class="external-list" id="tool-list"></div></article>');
  const list = document.querySelector("#tool-list");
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
        <button class="connection-switch" role="switch" aria-label="启用${tool.name}" aria-checked="${toolEnabled(config, tool.id)}" data-tool-enabled="${tool.id}" ${busy ? "disabled" : ""}><span></span></button>
      </div>
    </section>`).join("");
    list.querySelectorAll("[data-tool-enabled]").forEach(button => {
      button.onclick = () => toggle(button.dataset.toolEnabled);
    });
  }
  async function toggle(id) {
    if (busy) return;
    busy = true;
    render();
    try { config = await call("saveTool", { id, enabled: !toolEnabled(config, id), revision: config.revision }); }
    catch (error) { toast(error.message, true); }
    finally { busy = false; render(); }
  }
  render();
}
