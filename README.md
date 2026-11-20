# Autoloop

本地 Electron 工作区：Autoloop 负责触发与排队，调度 Agent 负责选择工作流，LangGraph 执行工作流节点。

启动后进入「总览」节点流程图：任务 → 调度/分配 → 实际工作流 → 输出。多个任务可汇入同一 Agent，并连到各自的流程与结果；运行中的节点和连线显示动效。支持选择历史执行、缩放、拖动画布和适应画布；点击节点进入任务、调度设置、实际流程实例或结果面板。旧记录缺少分配信息时显示未记录，不用当前设置猜测历史。

## 怎么用

1. 打开「Agent」，本机安装会自动检测。Claude Code、Codex、DeepSeek Harness 放在同一个列表里，点击展开设置，按需接入。模型下拉框读取各 Agent 的本机模型配置，可选择已有模型或沿用默认模型；已保存但暂未检测到的选择会保留。登录沿用各自的本机配置。支持查找 Claude Desktop 缓存的内置 Claude Code，并显示来源；拖动每行左侧的六点手柄调整顺序，顺序会保存，自动检测更新后仍保留。手柄也支持上下方向键。
2. 打开「工作流」，选择模板创建流程。点击图上的节点配置步骤，空白处拖动框选多个节点，Ctrl + 点击增减选择，拖动选中节点可整体移动（包括开始和结束）；缩放后仍保持相对位置，拖动中按 Esc 取消。单击空白取消选择。从右侧圆点连到下一节点的左侧圆点，也可用「添加连线」。点击连线可以设置条件。Ctrl+Z 撤销工作流草稿编辑，一次单独或整组拖动算一步；自动保存后仍可撤销。各流程的撤销记录相互独立，保留在当前窗口；输入框和代码编辑器使用各自的文字撤销。
3. 「State 字段」配置步骤间传递的数据。默认 `input` 是任务内容、`output` 是结果、`messages` 是处理记录；列表可追加，对象可合并，其余字段默认覆盖。勾选「启动输入」后，运行前可填写该字段。
4. 点击节点侧栏的「代码」查看实际逻辑；Python 节点的函数体可以直接编辑。顶部「代码」显示整份生成的 LangGraph 源码。
5. 默认自动保存，可在左侧「设置」关闭；关闭后点击「保存」或 Ctrl+S 提交当前页面，切页与重启保留本地草稿。工作流草稿按流程分别保留。列表提供启用开关、重命名和删除；左侧条目的“⋯”、右键或 Shift+F10 也可打开这些操作，重命名时 Enter 保存、Esc 取消。开关点击后立即切换，后台检查并保存当前草稿；失败时恢复原状态并提示原因。已启用流程保存并通过校验后自动生效，包括撤销后的保存。无效修改保留为草稿并显示原因，上一可执行版本继续保留。关闭开关影响后续调度，正在执行的实例继续使用原快照。
6. 编辑页点「运行测试」，选择工作目录并填写输入。测试执行当前草稿快照，不启用流程、不替换正式版本；内部手动测试项不显示为业务任务。运行后画布自动跟踪执行实例：正在处理的节点与连线显示动效，点击节点看输入、输出和错误，「State」查看实时数据。下拉列表可切换历史实例或返回「编辑草稿」；监视使用实际执行快照，与草稿分开。
   「Checkpoint」按实际节点名称显示进度，包含输入准备、开始和完成的节点，支持并行节点和更早记录。运行数据按字段展示：输入保留原文，结果渲染 Markdown，消息可折叠，自定义字段展开结构；更新字段有标记，原始 JSON 与检查点编号收在折叠项。选择记录只查看，不回退运行。需要人工确认时，在左侧「待确认」回答，流程会从保存的进度继续。旧运行日志缺少的节点细节不会补造。
7. 「任务」先显示列表：任务名、执行流程/分配方式、时间与最近状态。点击一行或「新建任务」展开右侧编辑面板；可关闭面板返回完整列表，未完成内容保留草稿。需要定时执行时，在面板选择时间；选择「按调度设置选择」时，在「Agent → 调度设置」指定人工选择或某个已接入的调度 Agent。调度 Agent 只能返回已启用工作流的编号。
8. 删除工作流使用列表里的红色垃圾桶。仍被业务任务引用、有未结束运行或待确认测试时会提示原因；已结束的内部测试项会自动清理，已完成运行记录保留。
9. 「运行记录」每行右侧的垃圾桶删除单条记录，详情页也可删除；右上角「清空记录」清理全部已结束记录，包括尚未加载的历史。工作流「执行记录」也可删除或清空当前流程的历史。运行中、排队中及待确认记录会保留；主记录与关联工作流记录同步清理。

在任务编辑页选择「收到事件时」，指定事件来源和事件类型，例如「本机测试」和 `note.created`。展开「测试事件」，填入示例内容并发送，任务会保存并通过原调度器实际排队。使用本机已有的来源密钥，测试时事件类型应只匹配当前任务。总览会在任务前显示对应事件。工作流可从 `input` 读取任务内容和事件数据，也可定义列表类型的 `events` 字段直接读取事件对象。

首次使用飞书时，打开「消息接入 → 飞书」右侧的开关，用手机飞书扫描二维码并确认创建应用。Autoloop 自动加密保存凭据并连接新机器人。连接后，可在手机飞书打开机器人私聊发消息。已接入的应用会沿用保存的凭据。Windows 下关闭窗口会收起到系统托盘，继续接收飞书。可在「设置」启用登录 Windows 后后台启动，从托盘菜单选择「退出」会结束接收。

历史清理标记保存在本机 `~/.agent-autoloop/desk/history.json`，刷新或重启后仍生效。清理从界面历史移除记录，底层执行日志、checkpoint 和用量数据保留。

Agent 在启动时、每分钟及回到窗口时按节流自动检测，更新期间保留正在编辑的字段。

Agent 状态分三层：「已发现」代表存在配置、安装目录、桌面应用或扩展线索；「可调用」代表找到启动文件并通过版本检查；「已接入」代表你已启用且当前可调用。列表展开后可查看发现依据。配置存在但无 CLI 的 Agent 仍展示，不能用于调度或节点；原接入偏好保留，检测恢复入口后继续生效。

检测查当前 PATH、Windows 注册表中的 PATH、常见 npm/bun/Volta/pnpm 安装目录、桌面内置 CLI 缓存和受支持的 VS Code 扩展。尊重绝对路径形式的 CLAUDE_CONFIG_DIR、CODEX_HOME、DSH_HOME。仅查看配置路径与目录条目，不解析模型凭据；仅有凭据文件不算安装依据，也不以桌面 GUI 启动器冒充 CLI。

提供单步 Agent、生成后检查、人工确认和纯 Python 四个模板。支持 Agent、Python、更新数据、条件分支、人工确认五类节点。条件按连线顺序判断，命中第一条后执行；有条件的节点必须保留一条无条件的「否则」连线。多条普通连线会并行执行；并行节点同时更新同一字段时，应使用合适的 reducer。

#### 论文下载到 Zotero

在 Windows 上接入一个 Agent，安装 uv，并在 Zotero 10+ 的「设置 → 高级」开启本地应用通信。在项目根目录运行 `node scripts/paper-download/install.mjs`，在本机 Autoloop 创建并启用「论文下载」。已有同名工作流时可用 `--update` 更新归档节点。uv 和 Python 的位置可用 `AUTOLOOP_PAPER_UV` 和 `AUTOLOOP_PAPER_PYTHON` 指定。

在「工作流 → 论文下载 → 运行测试」选择工作目录并填写研究方向或项目简介，`project` 指定 Zotero 顶层集合名称，留空沿用工作目录名。流程用 paper-search 检索 OpenAlex，筛选并获取最多 10 篇开放 PDF，存入「项目名 → 未处理」。第一次写入时 Zotero 会提示授权。选择「始终允许」后，Autoloop 使用 Windows 用户加密保存授权。重复运行会查阅同一项目的两个状态集合，并补齐先前上传失败的原文附件。

#### 批量翻译 Zotero 论文

在 Autoloop 接入 DeepSeek Harness 后，运行 `node scripts/paper-translate/install.mjs`。在「工作流 → 论文翻译 → 运行测试」中每行输入一个 DOI 或 Zotero 条目链接，一次输入 1–5 篇。一个工作流运行中最多 5 篇并行。遇到同 DOI 的多个条目或多个原文附件时，使用对应的 Zotero 条目或 PDF 附件链接。

流程图中有五个并列的 DeepSeek Harness Agent 节点，每个节点翻译一篇。输入少于五篇时，空位直接跳过。PDFMathTranslate-next 负责排版和拆分片段，每个片段走所在节点的 Agent 调用和用量记录。中文版和中英对照版作为附件保存到同一篇论文。两份译稿均入库后，论文从项目的「未处理」转入「已处理」。每篇单独记录结果，重跑时补齐缺的译稿。

原有直接调用 Harness 的任务仍可使用。工作流任务每次触发开启一次新的流程执行，人工确认后从该次执行的 checkpoint 恢复。

在「调用 Agent」节点勾选「保留 Agent 会话」后，桌面或飞书继续同一任务时可续接该节点的最近会话。同一流程内回到该节点也可续接。会话按任务、工作流、节点、工作目录和 Agent 启动配置隔离，草稿测试只保留本次运行内的会话。

## 启动与依赖

Windows 用户可双击 `Autoloop-Setup-版本-x64.exe`，在安装向导中选择当前账号可写、支持文件权限的目录。安装包自带调度核心、Node.js 和 LangGraph。安装版把配置、任务、运行记录、桌面草稿、缓存和日志保存在安装目录下的 `Data`，卸载会保留这个目录。连接外部 Agent 时需要先安装并登录该 Agent，任务的工作目录按各任务的设置选取。

升级旧版或改选安装位置时，安装器会显示数据源和目标目录，请等正在执行的任务结束，并从托盘退出旧桌面。安装器复制并校验数据后再启动新版，源目录留作回退。如果曾为旧数据目录单独注册调度服务，迁移前先用原 CLI 的 `service remove` 停止服务并解除登录自启。无人值守部署可在已经确认迁移源和目标后添加 `/MIGRATE`。直接调用安装版内置 CLI 时，先将 `AGENT_AUTOLOOP_HOME` 指向对应安装目录下的 `Data`。

构建 Windows 安装包用 `npm run package:win`，产物在 `artifacts/installer/`。构建需要 Node.js 24 x64、Git、嵌入式 Python 3.13 x64、uv 和 Inno Setup。默认从当前 Git 提交的 `core/` 打包调度核心，克隆桌面仓库即可取得这份源码。构建脚本中的工具路径可通过 `AUTOLOOP_PACKAGE_PYTHON`、`AUTOLOOP_PACKAGE_UV`、`AUTOLOOP_PACKAGE_ISCC`、`AUTOLOOP_PACKAGE_GIT` 指定。如需使用独立的核心检出，可以用 `AUTOLOOP_PACKAGE_CORE` 指向含固定上游提交的仓库。

`core/` 通过 Git subtree 导入上游 `KKKKhazix/agent-autoloop`。同步时先拉取需要的上游提交，再用 `git subtree merge --prefix=core --squash <上游提交>` 导入，同步更新 `scripts/package-win.mjs` 的核心版本并运行集成测试。

每次发布先同步更新 `package.json` 和 `package-lock.json` 的版本，构建并验证安装包，然后在私有分发仓库上传同版本的安装包。Git 标签、Release 和安装包使用同一个版本。以下以 0.2.18 为例，`$releaseCommit` 是已推送的提交 SHA，`$releaseNotes` 是发布说明文件的路径。

```powershell
gh release create v0.2.18 artifacts/installer/Autoloop-Setup-0.2.18-x64.exe --repo xyy54323/autoloop-desktop --target $releaseCommit --title "Autoloop 0.2.18" --notes-file $releaseNotes
```

## 从飞书手机端发布任务

1. 在 Autoloop 扫码接入后，用同一个飞书账号私聊机器人。如果组织要求审核，等飞书管理员批准后重新连接。如应用提示长连接失败，请在飞书开发者后台检查「事件与回调」都使用长连接。
2. 在「Agent → 调度设置」选择调度 Agent，并启用要用的工作流。为工作流设置默认工作目录，或在发布任务时选择工作区。
3. 扫码创建的新应用会自动设置「任务进度」和「任务发布」原生悬浮菜单，并订阅菜单点击事件。扫码确认页会申请修改应用信息权限，用于配置并发布该机器人。组织要求审核时，飞书审核通过后菜单才会显示。
4. 保持电脑联网并打开 Autoloop，在飞书私聊点击「任务发布」菜单或发送「发任务」。在卡片里选择工作流、工作区和权限，再填写任务并提交。工作流的默认目录可以留空，每次使用卡片选中的工作区。若已配置默认目录并将它添加为飞书工作区，也可在卡片里选择沿用。
5. 直接发文字请调度 Agent 分配新任务时，可在回卡中选权限，也可在消息首行写明「工作区权限：工作区可写」或「工作区权限：完全权限」。节点配置的更严格权限优先生效。任务卡会显示任务编号，结果会回到原私聊。
6. 回复任务卡可补充原任务，也可发「继续 #33」或「＃33 继续，核对测试结果」。发「继续上一条任务」时，如果有多个候选任务，机器人会列出可选任务。

## 开发环境

对于已配置的「基础开发」工作流，`node scripts/basic-development-approval.mjs` 会检查能否加入批准后执行的分支。加上 `--apply` 会通过原有保存入口发布该改动。

本机可双击目录内的 `启动 Autoloop.cmd`。关闭桌面窗口后，独立的 Autoloop 服务继续处理已有定时任务。

开发启动：

```powershell
npm ci
npm run build
npm start
```

需要 Node.js 24、Python 3.13 和 `runtime/requirements.txt` 中的依赖。开发版可连接已启动的调度服务。首次开发时，可从仓库根目录用 `node core/bin/agent-autoloop.ts init --command "node --version" --no-service` 初始化，再运行 `node core/bin/agent-autoloop.ts up`，并在启动桌面的终端把 `AUTOLOOP_DESK_CORE` 指向本仓库的 `core` 目录。测试和集成验收默认用这份核心。

本机已在 `F:\env\agent-autoloop` 配好独立 Python 环境，可用下面的命令补装依赖：

```powershell
F:\tool\uv\uv.exe pip install --python F:\env\agent-autoloop\Scripts\python.exe -r runtime/requirements.txt
```

其他 Python 安装位置可通过 `AUTOLOOP_DESK_PYTHON` 指定。开发构建默认使用 `%USERPROFILE%\.agent-autoloop`，可以用 `AUTOLOOP_DESK_HOME` 指定隔离的数据目录，并用 `AUTOLOOP_DESK_CORE` 指定核心源码。桌面程序只通过 Electron 主进程访问本机 API。

Harness 的模型选择通过单次运行配置覆盖传入，结束后清理临时文件，不修改 Harness 的默认模型；Claude Code 和 Codex 使用各自的模型参数。

Agent 节点使用本机 CLI 的权限与模型额度；检测到安装不等于已登录。Python 节点以当前本机用户权限执行所编辑的代码。这里不管理或复制模型凭据，也不提供 Python 操作系统沙箱。

## 技术与数据

Electron + HTML/CSS/JavaScript + CodeMirror 6，保留浅灰侧栏和文档编辑风格。工作流图使用 SVG，右侧代码由实际执行的同一份生成器产生；运行层使用 LangGraph、SQLite checkpoint。Autoloop 原调度核心保持独立。

- `backend/`：本机配置、Agent 检测、原生调度 API、工作流保存和桥接。
- `shared/workflows.mjs`：工作流数据、校验和 Python 代码生成。
- `runtime/`：LangGraph 执行、checkpoint、人工确认与外部 CLI 调用。
- `src/platform-ui.js`：Agent 接入、调度设置、流程画布、State 和代码抽屉。

本地工作流配置在 `.agent-autoloop/desk/platform.json`，运行快照、节点事件和 checkpoint 在 `.agent-autoloop/desk/runs/`。工作流配置和任务规则的新备份分别写入 `desk/backups/rolling/` 和 `backups/desk/rolling/`，各保留最近 64 份。保存使用版本检查和原子替换；Windows 短暂文件占用会有限重试，每次替换前重新核对配置版本。未完成输入会保留本地草稿。调度器与各个 Agent 的设置草稿分开保存，刷新或重开可恢复。未通过校验的设置需补全后才会生效。原生任务仍保存在 Autoloop 的 `rules.json` 中。

## 检查

```powershell
npm test
npm run build
npm run test:ui
npm run test:runtime
```

单元与集成测试覆盖真实 LangGraph、条件分支、人工确认与并行确认的独立恢复、CLI 协议和用量、启用版本保护、调度白名单。Electron 测试使用隔离配置和模拟调度接口；runtime 检查会启动临时 Autoloop，验证排队、原生确认卡片、checkpoint 恢复和停止进程树。测试不调用模型，不改真实业务任务。

配置、凭据、数据库、日志、截图、Python 环境和本地产品/交接文档不提交。测试产物在忽略的 `artifacts/` 目录。
