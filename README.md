# Autoloop

本地 Electron 桌面工作区。通过表单管理 Agent Autoloop 的任务、DeepSeek Harness 智能体、人工确认和运行记录。

## 启动

```powershell
npm ci
npm exec install-electron
npm run build
npm start
```

前提：Node.js 24、已安装并启动 Agent Autoloop，且已有一个可用的 DeepSeek Harness 接口。本机安装配置位于 `%USERPROFILE%\.agent-autoloop`。程序使用独立的 Electron 主进程访问本机调度 API，不对外提供 Web 服务。

## 功能

- 创建任务，选择工作目录和智能体；手动、每天、每周、每月或每小时执行。直接选择星期、日期和时间，Cron 收入默认折叠的高级设置。
- 立即运行、暂停、恢复、停止；在页面中回答待确认事项。
- 添加使用同一本机 Harness 安装的执行角色，配置只读或工作目录可写权限。
- 查看历史、执行结果、Token 用量与原始时间线；支持加载较早记录。
- 修改配置前调用 Autoloop 原生校验器，备份后原子替换；拒绝覆盖并发修改。
- 表单自动保存，切页和关闭不弹丢弃确认。未填写完整的内容保存为本地草稿，刷新或关闭重开可恢复；完整有效的内容自动写入正式配置。

模型和授权由 Harness 自身配置。本项目不新增模型凭据，不接入 LangGraph。智能体名称用于区分执行配置，具体角色与工作说明写在任务内容中。

## 技术

Electron + HTML/CSS/JavaScript + CodeMirror 6。布局参考 Typora 的侧栏和居中文档编辑区，使用自有样式及图标。Typora 在 Windows/Linux 使用 Electron，公开致谢中列出 CodeMirror：[官方说明](https://support.typora.io/What%27s-New-0.9.66/)、[致谢](https://support.typora.io/Acknowledgement/)。

Autoloop 作为独立调度底座运行，源码保留在相邻仓库。精简仅针对启用的功能，不删除调度核心、历史记录和恢复机制。`npm run slim` 可移除已识别的安装演示规则并将演示的两分钟 Harness 超时恢复为三十分钟。

## 检查

```powershell
npm test
npm run build
npm run test:ui
```

界面测试使用隔离的临时配置和模拟调度接口，不调用模型或改动真实用户任务。端到端产物在忽略的 `artifacts/` 中。检测到本机 Autoloop 时，服务测试额外调用其真实配置校验器。

`AUTOLOOP_DESK_HOME` 和 `AUTOLOOP_DESK_CORE` 仅用于隔离测试或自定义本地安装。配置文件、密钥、数据库、日志、截图和本地交接文档不提交。
