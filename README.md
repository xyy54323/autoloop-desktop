# Autoloop

本地 Electron 工作区：Autoloop 负责触发与排队，调度 Agent 负责选择工作流，LangGraph 执行工作流节点。

## 怎么用

1. 打开「Agent」，本机安装会自动检测。Claude Code、Codex、DeepSeek Harness 放在同一个列表里，点击展开设置，按需接入。模型与登录沿用各自的本机配置。支持查找 Claude Desktop 缓存的内置 Claude Code，并显示来源；拖动每行左侧的六点手柄调整顺序，顺序会保存，自动检测更新后仍保留。手柄也支持上下方向键。
2. 打开「工作流」，选择模板创建流程。点击图上的节点配置步骤，空白处拖动框选多个节点，Ctrl + 点击增减选择，拖动选中节点可整体移动（包括开始和结束）；缩放后仍保持相对位置，拖动中按 Esc 取消。单击空白取消选择。从右侧圆点连到下一节点的左侧圆点，也可用「添加连线」。点击连线可以设置条件。
3. 「State 字段」配置步骤间传递的数据。默认 `input` 是任务内容、`output` 是结果、`messages` 是处理记录；列表可追加，对象可合并，其余字段默认覆盖。勾选「启动输入」后，运行前可填写该字段。
4. 点击节点侧栏的「代码」查看实际逻辑；Python 节点的函数体可以直接编辑。顶部「代码」显示整份生成的 LangGraph 源码。
5. 默认自动保存，可在左侧「设置」关闭；关闭后点击「保存」或 Ctrl+S 提交当前页面，切页与重启保留本地草稿。工作流草稿按流程分别保留。回到工作流列表可重命名、启用、关闭或删除；左侧条目的“⋯”、右键或 Shift+F10 也可打开这些操作，重命名时 Enter 保存、Esc 取消。启用会检查并发布当前草稿。已启用流程修改后，在列表点「应用修改」更新正式版本；关闭影响后续调度，正在执行的快照继续保留。
6. 编辑页点「运行测试」，选择工作目录并填写输入。测试执行当前草稿快照，不启用流程、不替换正式版本；内部手动测试项不显示为业务任务。运行后画布自动跟踪执行实例：正在处理的节点与连线显示动效，点击节点看输入、输出和错误，「State」查看实时数据。下拉列表可切换历史实例或返回「编辑草稿」；监视使用实际执行快照，与草稿分开。
   「Checkpoint」按实际节点名称显示进度，包含输入准备、开始和完成的节点，支持并行节点和更早记录。运行数据按字段展示：输入保留原文，结果渲染 Markdown，消息可折叠，自定义字段展开结构；更新字段有标记，原始 JSON 与检查点编号收在折叠项。选择记录只查看，不回退运行。需要人工确认时，在左侧「待确认」回答，流程会从保存的进度继续。旧运行日志缺少的节点细节不会补造。
7. 需要定时执行时，新建「任务」，选择工作流和时间。选择「按调度设置选择」时，在「Agent → 调度设置」指定人工选择或某个已接入的调度 Agent。调度 Agent 只能返回已启用工作流的编号。
8. 删除工作流使用列表里的红色垃圾桶。仍被业务任务引用、有未结束运行或待确认测试时会提示原因；已结束的内部测试项会自动清理，已完成运行记录保留。
9. 「运行记录」每行右侧的垃圾桶删除单条记录，详情页也可删除；右上角「清空记录」清理全部已结束记录，包括尚未加载的历史。工作流「执行记录」也可删除或清空当前流程的历史。运行中、排队中及待确认记录会保留；主记录与关联工作流记录同步清理。

历史清理标记保存在本机 `~/.agent-autoloop/desk/history.json`，刷新或重启后仍生效。清理从界面历史移除记录，底层执行日志、checkpoint 和用量数据保留。

Agent 在启动时、每分钟及回到窗口时按节流自动检测，更新期间保留正在编辑的字段。

Agent 状态分三层：「已发现」代表存在配置、安装目录、桌面应用或扩展线索；「可调用」代表找到启动文件并通过版本检查；「已接入」代表你已启用且当前可调用。列表展开后可查看发现依据。配置存在但无 CLI 的 Agent 仍展示，不能用于调度或节点；原接入偏好保留，检测恢复入口后继续生效。

检测查当前 PATH、Windows 注册表中的 PATH、常见 npm/bun/Volta/pnpm 安装目录、桌面内置 CLI 缓存和受支持的 VS Code 扩展。尊重绝对路径形式的 CLAUDE_CONFIG_DIR、CODEX_HOME、DSH_HOME。仅查看配置路径与目录条目，不解析模型凭据；仅有凭据文件不算安装依据，也不以桌面 GUI 启动器冒充 CLI。

提供单步 Agent、生成后检查、人工确认和纯 Python 四个模板。支持 Agent、Python、更新数据、条件分支、人工确认五类节点。条件按连线顺序判断，命中第一条后执行；有条件的节点必须保留一条无条件的「否则」连线。多条普通连线会并行执行；并行节点同时更新同一字段时，应使用合适的 reducer。

原有直接调用 Harness 的任务仍可使用。工作流任务每次触发开启一次新的流程执行，人工确认后的恢复自动使用原 checkpoint，不需要勾选「沿用上一次会话」。

## 启动与依赖

本机可双击桌面 Autoloop 快捷方式或目录内 `启动 Autoloop.cmd`。关闭桌面窗口后，独立的 Autoloop 服务继续处理已有定时任务。

开发启动：

```powershell
npm ci
npm run build
npm start
```

需要 Node.js 24、已安装并启动的 Agent Autoloop、Python 3.13，以及 `runtime/requirements.txt` 中的依赖。本机已在 `F:\env\agent-autoloop` 配好独立 Python 环境，可用下面的命令补装依赖：

```powershell
F:\tool\uv\uv.exe pip install --python F:\env\agent-autoloop\Scripts\python.exe -r runtime/requirements.txt
```

其他安装位置可通过 `AUTOLOOP_DESK_PYTHON` 指定 Python 可执行文件。`AUTOLOOP_DESK_HOME` 指定本地数据目录，`AUTOLOOP_DESK_CORE` 指定 Autoloop 程序目录。程序默认使用 `%USERPROFILE%\.agent-autoloop`，只通过 Electron 主进程访问本机 API，不提供对外 Web 服务。

Agent 节点使用本机 CLI 的权限与模型额度；检测到安装不等于已登录。Python 节点以当前本机用户权限执行所编辑的代码。这里不管理或复制模型凭据，也不提供 Python 操作系统沙箱。

## 技术与数据

Electron + HTML/CSS/JavaScript + CodeMirror 6，保留浅灰侧栏和文档编辑风格。工作流图使用 SVG，右侧代码由实际执行的同一份生成器产生；运行层使用 LangGraph、SQLite checkpoint。Autoloop 原调度核心保持独立。

- `backend/`：本机配置、Agent 检测、原生调度 API、工作流保存和桥接。
- `shared/workflows.mjs`：工作流数据、校验和 Python 代码生成。
- `runtime/`：LangGraph 执行、checkpoint、人工确认与外部 CLI 调用。
- `src/platform-ui.js`：Agent 接入、调度设置、流程画布、State 和代码抽屉。

本地工作流配置在 `.agent-autoloop/desk/platform.json`，运行快照、节点事件和 checkpoint 在 `.agent-autoloop/desk/runs/`，配置备份在 `.agent-autoloop/desk/backups/`。保存使用版本检查和原子替换；Windows 短暂文件占用会有限重试，每次替换前重新核对配置版本，不覆盖其他窗口的修改。未完成输入会保留本地草稿，不弹丢弃确认，也不会拦截页面切换。调度器与各个 Agent 的设置草稿分开保存，刷新或重开可恢复；未通过校验的设置尚未生效，补全后自动保存，原有有效配置继续保留。原生任务仍保存在 Autoloop 的 `rules.json` 中。

## 检查

```powershell
npm test
npm run build
npm run test:ui
npm run test:runtime
```

单元与集成测试覆盖真实 LangGraph、条件分支、人工确认与并行确认的独立恢复、CLI 协议和用量、启用版本保护、调度白名单。Electron 测试使用隔离配置和模拟调度接口；runtime 检查会启动临时 Autoloop，验证排队、原生确认卡片、checkpoint 恢复和停止进程树。测试不调用模型，不改真实业务任务。

配置、凭据、数据库、日志、截图、Python 环境和本地产品/交接文档不提交。测试产物在忽略的 `artifacts/` 目录。
