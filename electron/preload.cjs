const { contextBridge, ipcRenderer } = require("electron");
const allowed = new Set([
  "undoText", "backgroundSettings",
  "snapshot", "editStatus", "saveTool",
  "workflowPackages", "applyWorkflowPackage", "bindWorkflowPackagePaths", "openWorkflowPackageInbox", "exportWorkflowPackage",
  "openWorkflowResult", "experimentDesignInputs", "startExperimentDesign", "pickExperimentReferences", "pickExperimentPlan",
  "storageReport", "clearStorageCache", "selectStorageInstallerFolder",
  "listWorkspaces", "saveLocalWorkspace", "removeLocalWorkspace", "openWorkspaceFolder",
  "saveTask", "referenceConversations",
  "sendTestEvent",
  "feishuStatus", "feishuConnect", "feishuDisconnect", "feishuPair", "feishuPrivateAccess",
  "feishuStartRegistration", "feishuOpenRegisteredBot",
  "feishuSaveWorkspace", "feishuDeleteWorkspace",
  "deleteTask",
  "saveAgent",
  "deleteAgent",
  "taskAction",
  "answer",
  "resolve",
  "stop",
  "runDetails",
  "retryWorkflow",
  "historyCleanupPreview", "deleteHistory", "clearHistory",
  "pickFolder",
  "openFolder",
  "getPlatform", "agentModels", "scanAgents", "reorderAgents", "saveExternal", "saveRouter", "saveWorkflow", "renameWorkflow", "organizeWorkflows", "setWorkflowEnabled", "deleteWorkflow", "workflowDeletionPreview", "workflowCode", "runWorkflow", "workflowRun", "workflowCheckpoints", "runtimeStatus", "pickAgent",
]);
contextBridge.exposeInMainWorld("desk", {
  async call(method, input) {
    if (!allowed.has(method)) throw new Error("未知操作。");
    const result = await ipcRenderer.invoke("desk", method, input);
    if (!result.ok) throw new Error(result.error);
    return result.data;
  },
  onShortcut(callback) {
    ipcRenderer.on("shortcut", (_event, action) => callback(action));
  },
});
