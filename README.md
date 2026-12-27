# Autoloop

Autoloop 是一个 Windows 桌面自动化工具。你可以把 Agent、Python 和人工确认连成工作流，在电脑上手动或定时运行，并从流程图查看每一步的输入、输出和错误。

## 安装

1. 从 [GitHub Releases](https://github.com/xyy54323/autoloop-desktop/releases/latest) 下载 Windows x64 安装包 `Autoloop-Setup-版本-x64.exe`。
2. 双击安装，选择当前账号有写入权限的目录，然后打开 Autoloop。调度和工作流运行环境随安装包提供。
3. 按需打开「Agent」，接入并登录已有的 Codex、Claude Code 或 DeepSeek Harness。天气查询无需 Agent。

## 通过小萌使用 AutoLoop

可选的 [Studio 本机接口](backend/studio/bridge.mjs)随本仓桌面程序一起打包。需要包含该接口的安装版和 MemoryStudio 0.49.0 或更高版本。在 Studio 的「工具 → 本机应用」启用 AutoLoop，再展开「工具目录 → AutoLoop」逐项管理。任务概览、审批和详细结果仍在 AutoLoop。

- 可以问小萌「AutoLoop 现在哪些任务在跑」「上次周报为什么没完成」。查询只取普通任务、状态与可提供的结果摘要。不会把原始指令、运行日志、工作区路径或凭证当作查询结果。
- 可以说「把周报改到每周一早上八点」「暂停之后的调度」。确认前请核对电脑上显示的目标、目录和修改内容。暂停不终止正在进行的工作。重跑以最新一轮和当前配置为准，从头开始。检查点续跑、工作流画布编辑和审核操作仍在 AutoLoop 完成。
- 新建任务选择已登记项目和启用的流程，未指定时间时仅手动运行。支持创建单步、复核和人工审核流程，或修改已有流程中指定的智能体步骤。改变执行路径前先检查关联任务。
- 任务提醒默认关闭。可以在 Studio 指定一台获准设备接收完成、失败、部分完成和待确认的文字提示。离线期间不会补发。

## 跑通第一个任务

新安装内置两个工作流：

| 工作流 | 怎么开始 |
| --- | --- |
| **天气查询** | 在「任务」新建手动任务，选择「天气查询」并选一个工作目录，填写城市名，例如「北京」。运行后可在执行记录查看气温、湿度和风速。城市名会发送到 [Open-Meteo](https://open-meteo.com/) 查询。 |
| **基础开发** | 接入 Codex，或在节点里选择已接入的 Agent。在「工作流」启用「基础开发」，新建任务并选择项目目录。Codex 先只读检查，修改方案经批准后执行。需要时可人工审核结果，附意见交回 Codex 返修。 |

任务面板的「运行」会启动一轮新执行。需要回答审批时，打开「待确认」。想看进度或排查失败，打开「总览」或「执行记录」，点击实际运行的节点。

## 用自己的工作流

- 在「工作流」新建流程，添加 Agent、Python、条件分支或确认节点。用 State 字段在节点之间传数据。
- 用「运行测试」检查草稿。正式任务需要选已启用的工作流；可以手动运行、定时运行或按事件触发。
- 可选接入飞书。在「消息接入 → 飞书」扫码配置，随后用同一飞书账号发布任务、查看进度、处理确认和接收结果。手机飞书私聊中的消息、任务卡和附件共用上下文。要带文件，打开「任务发布」，用「＋ → 文件」发送后即可提交。机器人追问用哪份文件时，可以直接在私聊回复。点底部「新会话」开始一段新对话。

## 数据和权限

- 安装版把任务、工作流和日志保存在安装目录的 `Data`。升级会保留已有工作流和运行记录；卸载前可自行备份。
- Agent 沿用你已安装的 CLI 和模型账号，可能使用该账号的额度。运行前请核对选中的工作目录和权限。Python 节点以当前系统账号执行。

## 从源码运行

需要 Node.js 24+ 与 Python 3.13。以下命令以 Windows PowerShell 为例，在仓库根目录执行：

```powershell
npm ci
python -m pip install -r runtime/requirements.txt
$env:AUTOLOOP_DESK_CORE = (Resolve-Path core).Path
node core/bin/agent-autoloop.ts init --command "node --version" --no-service
```

运行 `node core/bin/agent-autoloop.ts up` 启动调度，然后在另一个同样设置了 `AUTOLOOP_DESK_CORE` 的终端运行 `npm start`。测试使用 `npm test`，Windows 安装包由 GitHub Actions 构建。

## 许可证

桌面端使用 [MIT](LICENSE)。`core/` 来自 [Agent Autoloop](https://github.com/KKKKhazix/agent-autoloop)，保留[上游许可证](core/LICENSE)。
