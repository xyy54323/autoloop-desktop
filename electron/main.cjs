const {
  app,
  BrowserWindow,
  ipcMain,
  dialog,
  Menu,
  shell,
  safeStorage,
  desktopCapturer,
  screen,
  Tray,
} = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const { pathToFileURL } = require("node:url");

app.setName("Autoloop");
if (process.platform === "win32") app.setAppUserModelId("AutoloopDesk");
let window;
let service;
let tray;
let quitting = false;
const backgroundFlag = "--autoloop-background";
const html = path.join(__dirname, "../dist/index.html");
const pageUrl = pathToFileURL(html).href;
const appIcon = process.platform === "win32" ? path.join(__dirname, "autoloop.ico") : undefined;
const installed = app.isPackaged && process.platform === "win32";
const home = installed ? path.join(path.dirname(process.execPath), "Data") : process.env.AUTOLOOP_DESK_HOME;
let previousHome, startupError;
try {
  if (installed) {
    const marker = JSON.parse(fs.readFileSync(path.join(home, ".autoloop-install-data"), "utf8"));
    previousHome = marker.previousHome || undefined;
    const temp = path.join(home, "temp");
    fs.mkdirSync(temp, { recursive: true });
    app.setPath("temp", temp);
    process.env.TMP = process.env.TEMP = temp;
  }
  if (home) {
    const profile = path.join(home, "desktop-data");
    fs.mkdirSync(profile, { recursive: true });
    app.setPath("userData", profile);
    app.setPath("sessionData", profile);
  }
} catch (error) { startupError = error; }

function showWindow() {
  if (!window || window.isDestroyed()) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
}

function backgroundSettings({ openAtLogin } = {}) {
  if (!tray) return { supported: false };
  const args = process.defaultApp ? [`"${app.getAppPath()}"`, backgroundFlag] : [backgroundFlag];
  const options = { path: process.execPath, args };
  if (openAtLogin !== undefined) {
    if (typeof openAtLogin !== "boolean") throw new Error("登录启动设置无效。");
    app.setLoginItemSettings({ ...options, openAtLogin });
  }
  const login = app.getLoginItemSettings(options);
  return { supported: true, openAtLogin: login.openAtLogin && login.executableWillLaunchAtLogin };
}

if (startupError) {
  dialog.showErrorBox("Autoloop 启动失败", `无法使用安装目录下的数据。请重新运行安装程序。\n${startupError.message}`);
  app.exit(1);
} else if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", (_event, argv) => {
    if (!argv.includes(backgroundFlag)) showWindow();
  });
  app.once("before-quit", () => { quitting = true; });
  app.once("will-quit", () => tray?.destroy());
  app
    .whenReady()
    .then(async () => {
      const { DeskService } = await import("../backend/service.mjs");
      const { WorkflowPackages, exportWorkflowPackage, workflowPackageExtension } = await import("../backend/workflow-packages.mjs");
      const { storageReport, requestStorageCleanup, finishStorageCleanup } = await import("../backend/storage.mjs");
      service = new DeskService({
        ...(home ? { home } : {}),
        ...(app.isPackaged ? {
          root: path.join(process.resourcesPath, "core"),
          node: path.join(process.resourcesPath, "node", "node.exe"),
          python: path.join(process.resourcesPath, "python", "python.exe"),
        } : {}),
        ...(process.env.AUTOLOOP_DESK_CORE ? { root: process.env.AUTOLOOP_DESK_CORE } : {}),
      });
      const storage = { home: service.home, profile: app.getPath("userData"),
        installers: installed ? path.join(service.home, "installers") : path.join(__dirname, "../artifacts/installer") };
      const storageOptions = async () => {
        const { storageInstallerDirectory } = await service.platform.read();
        return { ...storage, installers: storageInstallerDirectory || storage.installers };
      };
      await finishStorageCleanup(storage).catch(error => console.error("桌面缓存清理失败：", error.message));
      const workflowPackages = new WorkflowPackages(service.platform);
      const scanPackages = () => { void workflowPackages.scan().catch(error => console.error("工作流包导入失败：", error.message)); };
      scanPackages();
      const packageTimer = setInterval(scanPackages, 3500);
      packageTimer.unref();
      app.once("before-quit", () => clearInterval(packageTimer));
      if (app.isPackaged) {
        const { startInstalledRuntime } = await import("../backend/installed-runtime.mjs");
        await startInstalledRuntime(service, previousHome);
      } else {
        await service.platform.relocateBridge().catch(error => {
          if (error.code !== "ENOENT") console.error("无法更新本机工作流入口", error.message);
        });
      }
      const { FeishuConnection } = await import("../backend/feishu.mjs");
      const { createDesktopCapture } = await import("../backend/desktop-capture.mjs");
      const { startToolService } = await import("../backend/tool-service.mjs");
      const capture = createDesktopCapture({ desktopCapturer, screen });
      capture.page = async () => {
        if (!window || window.isDestroyed()) throw new Error("Autoloop 窗口当前无法截图。");
        const image = await window.webContents.capturePage(undefined, { stayHidden: true });
        if (image.isEmpty()) throw new Error("Autoloop 当前页面无法截图。");
        return image.toJPEG(90);
      };
      const closeTools = await startToolService(service, capture).catch(error => {
        console.error("本机工具服务启动失败：", error.message);
      });
      const feishu = new FeishuConnection({ desk: service, secureStorage: safeStorage, capture });
      const feishuActions = new Map([
        ["feishuStatus", () => feishu.status()],
        ["feishuStartRegistration", () => feishu.startRegistration()],
        ["feishuOpenRegisteredBot", async () => shell.openExternal(await feishu.registeredBotUrl())],
        ["feishuConnect", () => feishu.connect()],
        ["feishuDisconnect", () => feishu.disconnect()],
        ["feishuPair", () => feishu.pair()],
        ["feishuPrivateAccess", input => feishu.setPrivateAccess(input)],
        ["feishuSaveWorkspace", input => feishu.updateWorkspace(input)],
        ["feishuDeleteWorkspace", input => feishu.updateWorkspace(input, true)],
      ]);
      void feishu.startSaved();
      const followupTimer = setInterval(() => {
        void service.taskFollowups.tick().catch(error => console.error("任务续接检查失败", error.message));
      }, 2500);
      followupTimer.unref();
      app.once("before-quit", () => { clearInterval(followupTimer); feishu.close(); closeTools?.(); });
      let lastScan = 0, scanning;
      const scanAutomatically = () => {
        if (process.env.AUTOLOOP_DESK_NO_SCAN === "1") return Promise.resolve();
        if (scanning) return scanning;
        if (Date.now() - lastScan < 60000) return Promise.resolve();
        lastScan = Date.now();
        scanning = service.scanAgents().catch(error => console.error("Agent 检测失败：", error.message)).finally(() => { scanning = null; });
        return scanning;
      };
      const discovery = scanAutomatically();
      const detectionTimer = setInterval(scanAutomatically, 60000);
      detectionTimer.unref();
      app.once("before-quit", () => clearInterval(detectionTimer));
      Menu.setApplicationMenu(
        Menu.buildFromTemplate([
          {
            label: "文件",
            submenu: [
              {
                label: "新建任务",
                accelerator: "CmdOrCtrl+N",
                click: () => window.webContents.send("shortcut", "new-task"),
              },
              {
                label: "保存",
                accelerator: "CmdOrCtrl+S",
                click: () => window.webContents.send("shortcut", "save"),
              },
              { type: "separator" },
              { role: "quit", label: "退出" },
            ],
          },
          {
            label: "编辑",
            submenu: [
              { label: "撤销", accelerator: "CmdOrCtrl+Z", click: () => window.webContents.send("shortcut", "undo") },
              { role: "redo", label: "重做" },
              { type: "separator" },
              { role: "cut", label: "剪切" },
              { role: "copy", label: "复制" },
              { role: "paste", label: "粘贴" },
              { role: "selectAll", label: "全选" },
            ],
          },
          {
            label: "视图",
            submenu: [
              { role: "reload", label: "刷新" },
              { role: "togglefullscreen", label: "全屏" },
              { role: "resetZoom", label: "实际大小" },
              { role: "zoomIn", label: "放大" },
              { role: "zoomOut", label: "缩小" },
            ],
          },
        ]),
      );
      ipcMain.handle("desk", async (event, method, input = {}) => {
        if (
          event.sender !== window.webContents ||
          event.senderFrame?.url !== pageUrl
        )
          return { ok: false, error: "不允许的来源。" };
        try {
          if (method === "undoText") { window.webContents.undo(); return { ok: true, data: null }; }
          if (method === "backgroundSettings") return { ok: true, data: backgroundSettings(input) };
          if (method === "storageReport") return { ok: true, data: await storageReport(await storageOptions()) };
          if (method === "clearStorageCache") return { ok: true, data: await requestStorageCleanup(await storageOptions(), () => window.webContents.session.clearCache()) };
          if (method === "selectStorageInstallerFolder") {
            const selection = await dialog.showOpenDialog(window, { title: "选择安装包文件夹", properties: ["openDirectory"] });
            if (!selection.canceled && selection.filePaths[0]) {
              const folder = selection.filePaths[0];
              await service.platform.update(null, data => { data.storageInstallerDirectory = folder; });
            }
            return { ok: true, data: await storageReport(await storageOptions()) };
          }
          if (feishuActions.has(method)) return { ok: true, data: await feishuActions.get(method)(input) };
          if (method === "workflowPackages") return { ok: true, data: await workflowPackages.scan() };
          if (method === "applyWorkflowPackage") return { ok: true, data: await workflowPackages.apply(input) };
          if (method === "bindWorkflowPackagePaths") return { ok: true, data: await workflowPackages.bind(input) };
          if (method === "openWorkflowPackageInbox") {
            const error = await shell.openPath(await workflowPackages.directory(workflowPackages.inbox));
            if (error) throw new Error(error);
            return { ok: true, data: null };
          }
          if (method === "exportWorkflowPackage") {
            const { filename, source } = await exportWorkflowPackage(service.platform, input.id);
            const folder = await workflowPackages.directory(workflowPackages.outbox);
            const selection = await dialog.showSaveDialog(window, {
              title: "导出工作流", defaultPath: path.join(folder, filename),
              filters: [{ name: "Autoloop 工作流包", extensions: [workflowPackageExtension.slice(1)] }],
            });
            if (selection.canceled || !selection.filePath) return { ok: true, data: null };
            if (!selection.filePath.toLowerCase().endsWith(workflowPackageExtension)) throw new Error("请使用 .autoloop-workflow 文件名");
            const { randomUUID } = await import("node:crypto");
            const { replaceFile } = await import("../shared/atomic-file.mjs");
            const temporary = path.join(path.dirname(selection.filePath), `.${randomUUID()}.tmp`);
            try {
              await fs.promises.writeFile(temporary, source, { flag: "wx", mode: 0o600 });
              await replaceFile(temporary, selection.filePath);
            } finally { await fs.promises.unlink(temporary).catch(() => {}); }
            return { ok: true, data: path.basename(selection.filePath) };
          }
          const methods = [
            "snapshot", "editStatus", "saveTool",
            "listWorkspaces", "saveLocalWorkspace", "removeLocalWorkspace",
            "saveTask", "referenceConversations",
            "sendTestEvent",
            "continueTask",
            "retryWorkflow",
            "deleteTask",
            "saveAgent",
            "deleteAgent",
            "taskAction",
            "answer",
            "resolve",
            "stop",
            "runDetails",
            "historyCleanupPreview", "deleteHistory", "clearHistory",
            "experimentDesignInputs", "startExperimentDesign",
            "getPlatform", "agentModels", "scanAgents", "reorderAgents", "saveExternal", "saveRouter", "saveWorkflow", "renameWorkflow", "organizeWorkflows", "setWorkflowEnabled", "deleteWorkflow", "workflowDeletionPreview", "workflowCode", "runWorkflow", "workflowRun", "workflowCheckpoints", "runtimeStatus",
          ];
          if (method === "pickFolder") {
            const result = await dialog.showOpenDialog(window, {
              title: "选择工作目录",
              properties: ["openDirectory"],
            });
            return {
              ok: true,
              data: result.canceled ? null : result.filePaths[0],
            };
          }
          if (method === "pickExperimentReferences") {
            const selection = await dialog.showOpenDialog(window, {
              title: "补充参考论文", properties: ["openFile", "multiSelections"],
              filters: [{ name: "论文文件", extensions: ["pdf", "docx", "md", "txt"] }],
            });
            return { ok: true, data: selection.canceled ? [] : selection.filePaths };
          }
          if (method === "pickExperimentPlan") {
            const selection = await dialog.showOpenDialog(window, {
              title: "选择实验方案文件", properties: ["openFile"],
              filters: [{ name: "Markdown", extensions: ["md", "markdown"] }],
            });
            return { ok: true, data: selection.canceled ? null : selection.filePaths[0] };
          }
          if (method === "pickAgent") {
            const result = await dialog.showOpenDialog(window, { title: "选择本机 Agent CLI", properties: ["openFile"], filters: [{ name: "Agent CLI", extensions: ["exe", "cmd", "ps1", "js", "cjs", "mjs"] }] });
            return { ok: true, data: result.canceled ? null : result.filePaths[0] };
          }
          if (method === "openFolder") {
            await shell.openPath(service.home);
            return { ok: true, data: null };
          }
          if (method === "openWorkspaceFolder") {
            const error = await shell.openPath(await service.workspaceFolder(input));
            if (error) throw new Error(error);
            return { ok: true, data: null };
          }
          if (method === "openWorkflowResult") {
            const error = await shell.openPath(await service.platform.resultFile(input));
            if (error) throw new Error(error);
            return { ok: true, data: null };
          }
          if (!methods.includes(method)) throw new Error("未知操作。");
          if (method === "getPlatform") await discovery;
          const data = await service[method](
            method === "snapshot" ? input.before : input,
          );
          return { ok: true, data };
        } catch (error) {
          return { ok: false, error: error.message || "操作失败。" };
        }
      });
      window = new BrowserWindow({
        width: 1240,
        height: 850,
        minWidth: 880,
        minHeight: 620,
        title: "Autoloop",
        icon: appIcon,
        backgroundColor: "#ffffff",
        show: false,
        titleBarStyle: "hidden",
        titleBarOverlay: {
          color: "#ffffff",
          symbolColor: "#737373",
          height: 36,
        },
        webPreferences: {
          preload: path.join(__dirname, "preload.cjs"),
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true,
          spellcheck: false,
        },
      });
      if (appIcon) {
        try {
          tray = new Tray(appIcon);
          tray.setToolTip("Autoloop");
          tray.setContextMenu(Menu.buildFromTemplate([
            { label: "打开 Autoloop", click: showWindow },
            { label: "退出", click: () => app.quit() },
          ]));
          tray.on("click", showWindow);
          window.on("close", event => {
            if (quitting) return;
            event.preventDefault();
            window.hide();
          });
          window.on("query-session-end", () => { quitting = true; });
        } catch (error) {
          tray?.destroy();
          tray = undefined;
          console.error("Autoloop 托盘启动失败：", error.message);
        }
      }
      window.on("focus", scanAutomatically);
      window.webContents.on("before-input-event", (event, input) => {
        const action = { z: "undo", s: "save" }[input.key.toLowerCase()];
        if (input.type === "keyDown" && input.control && !input.meta && !input.alt && !input.shift && action) {
          event.preventDefault();
          window.webContents.send("shortcut", action);
        }
      });
      window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
      window.webContents.on("will-navigate", (event) => event.preventDefault());
      await window.loadFile(html);
      if (!tray || !process.argv.includes(backgroundFlag)) window.show();
    })
    .catch((error) => {
      dialog.showErrorBox("Autoloop 启动失败", error.message);
      app.quit();
    });
  app.on("window-all-closed", () => app.quit());
}
