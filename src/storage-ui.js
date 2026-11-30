import { setPageContent } from "./page.js";

export const formatBytes = bytes => bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)} GiB`
  : bytes >= 1024 ** 2 ? `${(bytes / 1024 ** 2).toFixed(1)} MiB`
  : bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KiB` : `${bytes} B`;

export function mountStoragePage({ call, icon, toast, back }) {
  setPageContent(`<article class="document storage-page">
    <div class="page-heading"><button type="button" class="button subtle" id="back-settings" aria-label="返回设置">${icon("arrow")}</button><h1>存储</h1></div>
    <div class="preference-row"><span>桌面缓存</span><strong data-bytes="cache">…</strong></div>
    <div class="preference-row"><span>临时文件</span><strong data-bytes="temporary">…</strong></div>
    <div class="preference-row"><span>运行记录与检查点</span><strong data-bytes="runs">…</strong></div>
    <div class="preference-row"><span>安装包</span><strong data-bytes="installer">…</strong></div>
    <div class="storage-installer"><small id="storage-installer-path"></small><button type="button" class="button" id="storage-select-folder">选择安装包目录</button></div>
    <p id="storage-notice" class="small-note" role="status">正在统计…</p>
    <button type="button" class="button primary" id="clear-storage-cache" disabled>清理缓存</button>
  </article>`);
  const page = document.querySelector(".storage-page");
  const actionButton = page.querySelector("#clear-storage-cache");
  const installerButton = page.querySelector("#storage-select-folder");
  const notice = page.querySelector("#storage-notice");
  let busy = false;
  page.querySelector("#back-settings").onclick = back;
  function show(data) {
    for (const size of page.querySelectorAll("[data-bytes]")) size.textContent = formatBytes(data[size.dataset.bytes]);
    page.querySelector("#storage-installer-path").textContent = data.installerDirectory;
    notice.textContent = data.deferred ? "任务正在运行，过期临时文件稍后可清。再次启动应用时清理剩余桌面缓存。"
      : data.pending ? "网页缓存已清理。再次启动应用时清理剩余桌面缓存。"
      : `可清理的过期临时文件 · ${formatBytes(data.cleanableTemporary)}`;
  }
  async function run(method) {
    if (busy) return;
    busy = true;
    actionButton.disabled = installerButton.disabled = true;
    try {
      show(await call(method));
      if (page.isConnected && method === "clearStorageCache") toast("已清理可即时回收的缓存");
    } catch (error) {
      if (page.isConnected) { notice.textContent = "读取或清理存储时出错。"; toast(error.message, true); }
    } finally {
      busy = false;
      actionButton.disabled = installerButton.disabled = false;
    }
  }
  actionButton.onclick = () => run("clearStorageCache");
  installerButton.onclick = () => run("selectStorageInstallerFolder");
  void run("storageReport");
}
