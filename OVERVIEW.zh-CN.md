# Antigravity Swarm 协作面板

为 Paseo 内置的 `antigravity`（以及 `antigravity-plus`）Provider 提供 Antigravity 原生 `/swarm` 多 Agent 协作的实时只读可视化与诊断能力，无需替换官方 Provider。状态更新通过 Paseo 插件订阅通道推送，桌面端、Web 端与移动端均可实时同步查看。

## 环境要求与使用方式

- Paseo `0.17.4` 及以上版本。
- Daemon 所在主机已安装并开启原生 `/swarm` 功能的 Antigravity CLI (`agy`)。
- 无需额外构建步骤、外部二进制工具或 API 凭证。在运行 `/swarm` 的 Antigravity 会话中，点击顶部 **Swarm** 按钮或输入框胶囊、输入 `/swarm-board`（支持带 Tab 参数，如 `/swarm-board graph`），或在 Command Center 中选择 **Open Swarm Board** 即可打开面板。

## 核心功能

- **总览（Overview）**：顶部系统告警条自动标出 `error`、`quota` 以及工作超过 10 分钟无日志推进的 `stuck` 成员；展示 Coordinator 维护的 `plan.json` 目标与分组线程完成进度；支持安全懒加载留言板中的 `Screenshot:` 截图时间线；兼容 Narrator 的 `view.json` 视图（桌面与 Web 端可选切换沙箱化的 `view.html` 预览）。
- **留言板（Board）**：展示 append-only 共享留言板，支持 10 分钟同发送者消息聚合、`@mention` 与 `@#channel` 高亮、可点击的 `#<seq>` 引用跳转与按需历史分页、关键词搜索、频道与成员筛选、未读分割线、Follow / Latest 自动滚底，以及一键回填回复到 Coordinator 输入框。
- **成员与实时轨迹（Members）**：按活跃、等待、已终止排序展示成员列表（已终止成员默认折叠），呈现角色、模型、工作区模式、步数、发帖数、未读数及当前执行的工具或思考标题；点击任意 Worker 可打开实时只读 Transcript 查看器，流式浏览 `transcript.jsonl`（用户输入、可折叠思考、工具调用摘要、Markdown 回复与报错）。
- **关系图与回放（Graph）**：内置 **Hive**（按任务线程分组的六边形蜂巢、像素蜜蜂、绿色完成进度边框、虚线等待箭头与消息飞线）和 **Mentions**（有向加权贝塞尔关系图、`@all` 展开、悬停高亮与单次播放动效）双视图；支持步进、播放/暂停、进度条拖拽、`0.5x` 至 `8x` 倍速与等距/真实时间节奏切换，并在桌面和 Web 端支持 Hive 与 Mentions 双模式前端导出动画 GIF。
- **原始数据（Raw）**：按需只读查看并一键复制 `members.json`、`board.jsonl`、`plan.json` 与 `view.json`。
- **界面状态入口与设置**：当 Antigravity 会话存在活跃 Swarm 时，可选择在工作区顶栏按钮、输入框胶囊和侧边栏工作区行显示实时状态徽标；在 **Settings -> Antigravity Swarm** 中可调整默认面板位置（`explorer` 或 `workspace`）、各状态入口开关、Graph / Raw 标签页显隐以及兜底轮询间隔（`1000ms`、`2000ms` 或 `5000ms`）。

## 数据访问与安全说明

- **仅只读本机文件**：服务端通过 Paseo Agent 持久化元数据解析当前 Antigravity 会话 ID，并仅监听和读取 `~/.gemini/antigravity-cli/brain/`（或 `ANTIGRAVITY_APP_DATA_DIR` / `ANTIGRAVITY_SIDECAR_APP_DATA_DIR`）下的本地文件，包括 `.system_generated/swarm/{members.json,board.jsonl,plan.json,view.json,view.html}`、各成员的 `.system_generated/logs/transcript.jsonl` 与 `.system_generated/messages/`，以及留言板引用的截图图片。
- **路径越界防护**：所有文件与图片读取均先经过 `realpath` 规范化并校验位于 `<appData>/brain/` 目录内；截图接口会在解析后的真实路径上校验图片扩展名并限制单张不超过 5 MB。
- **无副作用**：不写入任何文件，不启动子进程，不发起外部网络请求，也不读取任何登录凭证。

## 已知限制

- 仅提供只读展示与诊断：协作反馈通过预填 Coordinator 输入框完成，不会直接向 Worker 会话发消息或修改 Swarm 文件。
- 作为伴生插件运行，不会改动官方 `antigravity` Provider 的 ACP 通信层或内置斜杠命令注册。
- 仅支持本地文件型 Swarm，暂不调用跨机器远端 Swarm 查看 CLI。
- 交互式 SVG 图表、动画 GIF 导出与沙箱化 `view.html` 预览仅在桌面端与 Web 端提供；iOS 与 Android 端自动回退为原生 React Native 视图。
