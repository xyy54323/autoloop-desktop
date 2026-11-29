import { confirmAction } from "./dialog.js";

export function showWorkflowPackageInbox({ call, escape, toast, openWorkflow, changed }) {
  if (document.querySelector("#workflow-package-dialog")) return;
  const dialog = document.createElement("dialog");
  dialog.className = "app-confirm workflow-package-dialog";
  dialog.id = "workflow-package-dialog";
  dialog.setAttribute("aria-labelledby", "workflow-package-title");
  dialog.innerHTML = `<div class="confirm-heading"><h2 id="workflow-package-title">工作流导入</h2>
    <button type="button" class="icon-button confirm-close" aria-label="关闭">×</button></div>
    <p>把 .autoloop-workflow 文件放入导入文件夹。新增工作流会进入草稿。</p>
    <div class="workflow-package-actions"><button type="button" class="button" data-package-folder>打开导入文件夹</button><button type="button" class="button" data-package-refresh>刷新</button></div>
    <div class="workflow-package-list" aria-live="polite"></div>`;
  const container = dialog.querySelector(".workflow-package-list");
  const previousFocus = document.activeElement;
  let packages = [], busy = false, displayed = "";
  function render(next) {
    const signature = JSON.stringify(next);
    if (!dialog.isConnected || signature === displayed) return;
    displayed = signature;
    packages = next;
    container.innerHTML = packages.map((item, index) => {
      const { status, name, filename, error, modules, agents, dependencies } = item;
      const note = status === "conflict" ? `已有「${item.targetName || name}」工作流`
        : status === "imported" ? item.id ? `已导入草稿${modules ? ` · ${modules} 个子流程` : ""}` : "此版本已处理"
        : error;
      return `<section class="workflow-package-item" data-package-index="${index}">
        <strong>${escape(name || filename)}</strong><small>${escape(note)}</small>
        ${agents?.length ? `<small>请配置 Agent · ${escape(agents.join("、"))}</small>` : ""}
        ${item.id ? '<small>可在流程设置中选择本机工作区。</small>' : ""}
        ${dependencies?.length ? `<form class="workflow-package-dependencies">${dependencies.map(entry =>
          `<div class="form-field"><label for="pkg-${index}-${escape(entry.id)}">${escape(entry.name)}</label><input id="pkg-${index}-${escape(entry.id)}" data-package-path="${escape(entry.id)}" placeholder="本机绝对路径"></div>`).join("")}<button type="submit" class="button">保存依赖路径</button></form>` : ""}
        <div class="workflow-package-actions">
          ${item.targetId ? '<button type="button" class="button" data-package-action="upgrade">升级为草稿</button>' : ""}
          ${status === "conflict" ? '<button type="button" class="button" data-package-action="copy">另存副本</button>' : ""}
          ${item.id ? '<button type="button" class="button" data-package-action="open">打开草稿</button>' : ""}
        </div></section>`;
    }).join("") || '<p class="small-note">导入文件夹暂无工作流包。</p>';
  }
  async function action(work) {
    if (busy) return;
    busy = true;
    try { await work(); }
    catch (error) { if (dialog.isConnected) toast(error.message, true); }
    finally { busy = false; }
  }
  const refresh = () => action(async () => { render((await call("workflowPackages")).packages); await changed(); });
  dialog.querySelector(".confirm-close").onclick = () => dialog.close();
  dialog.querySelector("[data-package-folder]").onclick = () => action(() => call("openWorkflowPackageInbox"));
  dialog.querySelector("[data-package-refresh]").onclick = refresh;
  container.onclick = event => {
    const button = event.target.closest("[data-package-action]");
    if (!button) return;
    const item = packages[Number(button.closest("[data-package-index]").dataset.packageIndex)];
    const mode = button.dataset.packageAction;
    void action(async () => {
      if (mode === "open") { dialog.close(); await openWorkflow(item.id); return; }
      if (mode === "upgrade" && !await confirmAction({ title: "升级工作流", confirmLabel: "导入并停用",
        message: `更新「${item.targetName}」的草稿并暂停这个工作流。检查新版本后可以重新启用。`,
      })) return;
      render((await call("applyWorkflowPackage", { filename: item.filename, digest: item.digest, mode,
        targetId: item.targetId, targetUpdatedAt: item.targetUpdatedAt })).packages);
      await changed();
    });
  };
  container.onsubmit = event => {
    event.preventDefault();
    const item = packages[Number(event.target.closest("[data-package-index]").dataset.packageIndex)];
    const paths = Object.fromEntries([...event.target.querySelectorAll("[data-package-path]")].
      filter(input => input.value.trim()).map(input => [input.dataset.packagePath, input.value.trim()]));
    if (!Object.keys(paths).length) { toast("请填写至少一个本机路径", true); return; }
    void action(async () => {
      render((await call("bindWorkflowPackagePaths", { filename: item.filename, digest: item.digest, paths })).packages);
      await changed();
    });
  };
  const timer = setInterval(() => {
    if (!container.querySelector("input:focus")) void refresh();
  }, 3500);
  dialog.addEventListener("close", () => {
    clearInterval(timer);
    dialog.remove();
    if (previousFocus?.isConnected) previousFocus.focus();
  }, { once: true });
  document.body.append(dialog);
  dialog.showModal();
  void refresh();
}
