import { experimentConditions } from "../shared/experiment-design.mjs";

export async function editExperimentDesign(call, id, escape) {
  const { workspace, ideas } = await call("experimentDesignInputs", { id });
  const previousFocus = document.activeElement;
  const dialog = document.createElement("dialog");
  dialog.className = "app-confirm experiment-design-dialog";
  dialog.setAttribute("aria-labelledby", "experiment-design-title");
  dialog.innerHTML = `
    <div class="confirm-heading"><h2 id="experiment-design-title">实验设计</h2>
      <button class="icon-button confirm-close" type="button" aria-label="关闭">×</button></div>
    <form>
      <div class="form-field"><label>项目工作区</label><div class="experiment-workspace">${escape(workspace)}</div></div>
      <fieldset class="form-field"><legend>创新点</legend>
        ${ideas.map(item => `<label class="checkbox-label">
          <input type="checkbox" name="selected" value="${item.index}">${escape(item.title)}</label>`).join("")}
        <label for="experiment-own">补充创新点和要验证的主张</label>
        <textarea id="experiment-own" name="own" rows="2" maxlength="700"></textarea>
      </fieldset>
      <fieldset class="form-field"><legend>参考论文</legend>
        <div id="experiment-references" aria-live="polite"></div>
        <ul id="experiment-attachments"></ul>
        <button class="button" type="button" id="experiment-add-papers">添加论文文件</button>
      </fieldset>
      <fieldset class="form-field"><legend>实验条件</legend>
        <label class="checkbox-label"><input type="radio" name="mode" value="manual" checked>手动填写</label>
        <label class="checkbox-label"><input type="radio" name="mode" value="inventory">让 AI 盘点项目</label>
        <div id="experiment-inventory-note" class="help" hidden>盘点后会请你确认并补充这三项条件。</div>
        ${experimentConditions.map(([key, label, hint]) => `
          <label for="experiment-${key}">${label}</label>
          <textarea id="experiment-${key}" name="${key}" rows="2" maxlength="540" placeholder="${hint}"></textarea>`).join("")}
      </fieldset>
      <div class="error" role="alert"></div>
      <div class="confirm-actions"><button class="button" type="button" data-cancel>取消</button>
        <button class="button primary" type="submit">开始设计</button></div>
    </form>`;
  const form = dialog.querySelector("form");
  const submit = form.querySelector('[type="submit"]');
  const error = form.querySelector('[role="alert"]');
  const pick = form.querySelector("#experiment-add-papers");
  const paths = new Set();
  let busy = false;
  const chosen = () => new FormData(form).getAll("selected").map(Number);

  function showReferences() {
    const titles = new Set();
    for (const idea of ideas.filter(item => chosen().includes(item.index))) {
      const paper = idea.reference;
      if (paper) titles.add(paper.title + (paper.page ? " · 第 " + paper.page + " 页" : ""));
    }
    form.querySelector("#experiment-references").textContent =
      [...titles].join("；") || "勾选创新点后带出关联论文，也可以添加自己的文件。";
  }

  function showAttachments() {
    const list = form.querySelector("#experiment-attachments");
    list.replaceChildren(...[...paths].map(file => {
      const item = document.createElement("li"), remove = document.createElement("button");
      remove.type = "button";
      remove.className = "button subtle";
      remove.textContent = "移除";
      remove.onclick = () => { paths.delete(file); showAttachments(); };
      item.append(file.split(/[\\/]/).at(-1) + " ", remove);
      return item;
    }));
    list.hidden = !paths.size;
  }

  form.onchange = event => {
    if (event.target.name === "selected") showReferences();
    if (event.target.name === "mode") form.querySelector("#experiment-inventory-note").hidden = event.target.value !== "inventory";
  };
  pick.onclick = async () => {
    pick.disabled = true;
    error.textContent = "";
    try {
      const next = new Set([...paths, ...await call("pickExperimentReferences")]);
      if (next.size > 10) throw new Error("最多可补充 10 份参考文件。");
      for (const file of next) paths.add(file);
      showAttachments();
    } catch (issue) { error.textContent = issue.message; }
    finally { pick.disabled = false; }
  };

  showReferences();
  showAttachments();
  document.body.append(dialog);
  return new Promise(resolve => {
    const finish = value => {
      if (!dialog.isConnected) return;
      dialog.close();
      dialog.remove();
      previousFocus?.focus();
      resolve(value);
    };
    const dismiss = () => { if (!busy) finish(null); };
    dialog.querySelector(".confirm-close").onclick = dismiss;
    dialog.querySelector("[data-cancel]").onclick = dismiss;
    dialog.addEventListener("cancel", event => { event.preventDefault(); dismiss(); });
    form.onsubmit = async event => {
      event.preventDefault();
      if (busy || pick.disabled) return;
      const data = new FormData(form);
      busy = true;
      submit.disabled = true;
      error.textContent = "";
      try {
        finish(await call("startExperimentDesign", {
          id, selected: chosen(), own: data.get("own"), mode: data.get("mode"),
          attachments: [...paths], conditions: Object.fromEntries(experimentConditions.map(([key]) => [key, data.get(key)])),
        }));
      } catch (issue) { error.textContent = issue.message; }
      finally { busy = false; submit.disabled = false; }
    };
    dialog.showModal();
  });
}
