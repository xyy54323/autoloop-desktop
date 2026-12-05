# Autoloop

Autoloop 是一个 Windows 桌面自动化工具。你可以把 Agent、Python 和人工确认连成工作流，在电脑上手动或定时运行，并从流程图查看每一步的输入、输出和错误。

## 安装

1. 从 [GitHub Releases](https://github.com/xyy54323/autoloop-desktop/releases/latest) 下载 Windows x64 安装包 `Autoloop-Setup-版本-x64.exe`。
2. 双击安装，选择当前账号有写入权限的目录，然后打开 Autoloop。调度和工作流运行环境随安装包提供。
3. 按需打开「Agent」，接入并登录已有的 Codex、Claude Code 或 DeepSeek Harness。天气查询无需 Agent。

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

## 项目交接

- **飞书凭据恢复。** 飞书配置保存在数据目录的 `desk/feishu.json`，凭据由 Electron `safeStorage` 加密。重装 Windows 或迁移数据后，如果旧凭据无法解密，打开「消息接入 → 飞书」的开关重新扫码。新应用写入前会备份旧配置。飞书应用凭据仍可用时，Autoloop 会自动重新生成无法读取的本机调度密钥。
- **飞书对话上下文。** 私聊、任务卡、附件及追问的上下文存入 `desk/feishu.json`，App 重启后可继续使用。发给 Agent 的历史有长度限制，引用较早消息时会额外带上原消息。绑定账号点击机器人菜单「新会话」才开始新上下文。之前已提交的任务仍会执行并保留运行历史。扫码接入的应用会自动发布新版菜单，手动接入时可在飞书后台配置事件键 `autoloop_new_conversation` 并发布。
- **飞书任务附件。** 机器人从已绑定的私聊接收 `im.message.receive_v1` 文件消息，先记录到本机收件箱。任务写「这个是什么」或「看看这个」且只有一份可用附件时，Autoloop 直接带上文件。其他任务由调度 Agent 根据正文、候选文件名和私聊上下文匹配。手动选定的工作流照常使用。需要补充时，机器人记住原卡片和候选文件，可以回复「就这个文件」或「用第二个」接续。多张卡都在等附件时，引用对应卡片的追问即可指定任务。
- **附件数据与验收。** 未匹配的文件可在 24 小时内随已打开的任务卡片提交。每项任务最多 5 个文件，每个最多 20 MB。文件匹配成功后写入数据目录的 `desk/feishu-attachments`，工作流事件携带附件名称、本机路径和字节数，也可定义类型为 `list` 的 `attachments` 字段读取清单。升级会保留已保存文件及尚未处理的文件消息。手机验收可同时打开两张卡片，发不同用途的文件，再手动选择工作流提交其中一张，检查该运行的附件清单。两份同名文件用于验证补充附件编号的流程。
- **DeepSeek Harness 启动检查。** 安装检测会优先使用当前发现的桌面入口，找不到可用入口时会再检查已经保存的路径。可用 `--version` 核验该路径指向的 CLI，再在「Agent」查看是否显示「已接入」。扫描会保留启用状态、可用模型和超时设置。
- **Agent 模型选择。** 模型下拉框使用本机配置读取结果。扫描和保存时会清理已从列表移除的选项，恢复为「沿用默认模型」。模型配置暂时缺失或读取不完整时，保留之前的选择。排查时，可先从 Agent 的本机配置中移除所选模型，再打开设置确认下拉框和保存值都已更新。
- **验证与发布。** 运行 `npm test`。如需覆盖工作流运行测试，将 `AUTOLOOP_DESK_PYTHON` 指向已安装 `runtime/requirements.txt` 依赖的 Python。发布前同步更新 `package.json`、`package-lock.json` 和 `src/release-notes.json`。提交后将与版本一致的 `v<版本>` 标签推到 GitHub。等待 Windows 构建通过安装验证，再下载正式包并按 SHA-256 校验，升级到原安装目录。[GitHub Releases](https://github.com/xyy54323/autoloop-desktop/releases/latest)

## 许可证

桌面端使用 [MIT](LICENSE)。`core/` 来自 [Agent Autoloop](https://github.com/KKKKhazix/agent-autoloop)，保留[上游许可证](core/LICENSE)。
