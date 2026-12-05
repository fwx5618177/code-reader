# 技术架构与工程记录

- [1. 总体分层](#1-总体分层)
- [2. 主进程](#2-主进程)
- [3. 渲染进程](#3-渲染进程模块)
- [4. 存储与版本](#4-存储与版本)
- [5. UI 架构](#5-ui-架构)
- [6. LaTeX 渲染](#6-latex-渲染链路)
- [7. Markdown 写作](#7-markdown-写作链路)
- [8. 工程记录](#8-关键问题与根因记录)

## 1. 总体分层

### 1.1 桌面进程与子包

| 入口 | 职责 |
| --- | --- |
| `packages/desktop/src/main` | Electron 主进程，处理文件、SQLite、AI、插件安装和系统接口。 |
| `packages/desktop/src/main/preload.ts` | 暴露注册过的 IPC 接口。 |
| `packages/desktop/src/render` | React 工作台、编辑器、渲染器与插件 Worker。 |
| `packages/mobile/src` | 移动工作台与编辑器，通过 Capacitor 调用原生目录、分享、录音、OCR 和凭据接口。 |
| `packages/mobile/src/shared-rendering` | 复用与 Electron 无关的 Markdown 和 LaTeX 渲染代码。 |
| `packages/sync-relay`、`site-host`、`web-clipper` | 自建中继、笔记站点托管、浏览器剪藏与外部消息收集。 |

### 1.2 共享包接入

| 包 | 调用位置 |
| --- | --- |
| `markdown-parser` | `lib/markdown` 分词、编辑器往返、大纲和引用提取。 [解析器设计](04-MARKDOWN_PARSER.md) |
| `syntax-parser`、`format-parser` | `lib/latex` 的语法诊断、折叠、引用与格式识别。 |
| `autocomplete-service`、`autocomplete-service-extras` | 代码片段、Emoji、斜杠菜单、双链和 LaTeX 补全。接入 CodeMirror、ProseMirror 与公式文本框。 |
| `fuzzy-match-algorithm` | 补全排序、拼写建议和编辑距离。 |
| `text-buffer` | `lib/latex/latex-document.ts` 的文本存储。 |
| `diff-algorithm` | `lib/writing` 版本对比与缓存，`vault-sync` 用直方图差分合并 Markdown。 |
| `search-service`、`vault-search` | 写作全文搜索与增量索引，桌面和移动端组合查询。 |
| `vault-views`、`reading-formats` | 画布、Bases、书签、图谱与跨端附件阅读。 |
| `vault-sync` | 桌面与手机共用文件版本链、同步协议和写入意图。 |
| `plugin-system` | 桌面插件的扩展点、激活、依赖和版本判断。 |

`syntax-parser-extras`、`diff-algorithm-extras` 和 `plugin-system-extras` 提供按需引入的算法或工具。桌面插件实际运行在 Worker 内。 [包职责](00-README.md#2-仓库结构) · [桌面算法入口](../packages/desktop/src/render/lib/ALGORITHMS_README.md)

### 1.3 子包构建

共享库通过 workspace 包接口引用。TypeScript 库构建前清理 `dist`，防止旧声明与代码残留。`test-support` 由 Vitest 直接读取源码。 [工作区命令](00-README.md#3-开发命令)

## 2. 主进程

| 模块 | 入口 | 职责 |
| --- | --- | --- |
| 知识库 | `main/workspace` | 管理工作区注册表。切换时落盘、切换 SQLite、重载窗口。失败时恢复原库。 |
| 数据库 | `main/database/sqlite.ts`、`statements.ts` | SQLite 初始化、迁移、预编译语句和事务。 |
| 搜索 | `search-ipc-handlers.ts`、`semantic-search.ts` | SQLite FTS、关键词偏移、向量相似度和问答检索。 |
| 版本 | `version-history.ts`、`version-retention.ts` | 创建、预览与恢复快照，按时间分层保留。 |
| 落盘 | `main/flush/flush-coordinator.ts`、`window-flush.ts` | 关闭窗口或切换环境前协调保存。 |
| 同步 | `main/sync` | 管理库交换、文件夹同步、凭据和共享，见第 4.4 节。 |
| 导入与备份 | `main/transfer/backup.ts`、`files.ts` | 本机备份、恢复、导入原始资料与导出。 |
| AI 与 Agent | `main/ai`、`main/agent/agent-executor.ts` | 配置服务商，执行转写、摘要、标签、向量索引和流式问答。 |
| 媒体 | `main/ocr/ipc-handlers.ts`、`main/media/media-protocol.ts` | OCR 与音视频 Range 请求。只读取当前库登记的文件。 |
| 插件 | `main/plugins/{package-files,trust,market,catalog}.ts` | 保存用户添加的市场索引，固定所选版本与 ZIP 哈希，验签并安装。 |
| 网页剪藏 | `main/web/ipc-handlers.ts` | 网页抓取、正文提取和剪藏收件箱。 |
| 更新 | `main/updater` | 复用平台安装器和差分规划，在 `userData/update-transfers` 暂存区段和整包。按版本及清单哈希隔离，下载完成后由安装器继续校验和安装。 |
| 系统接口 | `main/tray`、`main/index.ts`、`main/spellcheck` | 托盘与最近条目、窗口与菜单、自定义词典。 |

## 3. 渲染进程模块

| 入口 | 职责 |
| --- | --- |
| `components/RichEditor`、`SplitEditor` | ProseMirror 富文本、CodeMirror 代码块、文档标签页与分栏。 |
| `lib/markdown`、`lib/latex`、`lib/math` | 文档解析、LaTeX 源码与预览、自研数学渲染。 |
| `lib/documents`、`lib/editor-tabs` | 文档会话、自动保存、分栏状态和标签恢复。 |
| `lib/knowledge`、`lib/file-system`、`lib/folders` | 条目、知识库目录和分类。 |
| `lib/links`、`lib/entities` | 双链补全、反链、重命名引用和实体图谱。 |
| `lib/writing` | 全文索引、持久化、差分和 Worker 调度。 |
| `lib/editor`、`lib/spellcheck` | 语言注册、补全、编辑命令与词典管理。 |
| `lib/reading` | 网页、PDF 和 EPUB 阅读、进度与摘录。 |
| `lib/transfer` | 迁移映射、链接重写和导入导出。 |
| `lib/agent`、`lib/categorization` | Agent 状态、分类建议与用户审阅。 |
| `lib/core`、`services`、`theme` | 应用存储、IPC 调用与主题。 |
| `lib/plugins`、`services/pluginService.ts` | 校验清单，过滤权限，按依赖激活 Worker，注册命令、界面、主题和语言贡献。 |

插件 Worker 禁止直接访问 DOM、Node.js、网络与浏览器持久化。宿主按授权提供文档和界面 API。停用时注销贡献。更新及恢复按签名策略处理，同 ID 的精选与用户插件分开管理。 [插件清单与 API](01-USER_GUIDE.md#132-编写插件)

## 4. 存储与版本

### 4.1 存储位置

| 内容 | 位置 |
| --- | --- |
| 默认知识库、其他管理库 | `userData`、`userData/workspaces/<id>/`。注册表在 `config/workspaces.json`。 |
| 条目、标签、链接、实体、任务、版本 | 各知识库的 `data/knowledge.db`。媒体原件和 OCR 结果分别在 `attachments/`、`ocr-results/`。 |
| 原目录笔记与附件 | 用户选定的目录。SQLite 保存索引、相对路径、已知版本和应用数据。 |
| 设置、AI 凭据、用户插件 | `userData/settings.json`、`config/ai-config.json`、`plugins/<id>/`。 |
| 插件市场 | `userData/config/plugin-market.json`。按索引下载，核对 ZIP 的 SHA-256，并按信任策略校验 Ed25519 签名。 |
| 页面、标签栏、插件本机存储 | localStorage。 |
| 写作索引与移动同步状态 | IndexedDB。 |
| 桌面文档快照 | SQLite 的 `document_versions`。保存执行器按 5 分钟间隔建版本，也支持手动创建。 |

### 4.2 原目录、索引与视图

- `VaultIndex` 跟踪磁盘变化。`vault_documents` 保存条目 ID、相对路径、版本和文件标识。写入失败回滚数据库事务，并发正文另存副本。
- 原目录附件就地读取。PDF、EPUB 提取文本时校验原文件版本，再更新全文索引。
- `vault-search` 将 Markdown 结构分析、RE2 与索引放在 Worker 中。全局查询和 `query` 代码块分别订阅同一索引，按工作区隔离。
- Canvas 和 Bases 共用文档会话、保存与冲突处理。Canvas 用 HTML 卡片和 Canvas 2D 连线。Base 属性编辑先落盘相关笔记，再按原版本更新该字段，保留其他 YAML 和正文。

### 4.3 移动端文件访问

iOS 用安全作用域书签恢复授权，Android 用 Storage Access Framework 保存目录权限。写回时核对原始修订号，冲突时保留草稿。同步凭据存入 iOS 钥匙串或由 Android Keystore 加密保存。 [原生实现](../packages/mobile/README.md)

### 4.4 同步与版本恢复

| 场景 | 处理 |
| --- | --- |
| SQLite 管理库 | 共享目录交换规范化条目、标签及附件。按内容哈希去重。远端基线匹配时快进，并发正文按版本时钟裁决并保留副本。 |
| 文件夹知识库 | 比较库内路径、父版本和文件哈希。附件分块校验并在完成后发布。写入意图用于中断恢复。 |
| 并发 Markdown | 查找共同基线，通过直方图差分合并不重叠行。合并版本引用分支头。缺少可信基线或行修改重叠时保留冲突副本。 |
| 历史恢复 | 从版本日志选择记录。预览与恢复读取固定身份的交换目录，写回前校验本机版本，恢复结果生成新版本。 |
| 网络中继 | `VaultObjectExchange` 和 `HttpExchangeIO` 复用版本链。服务端用访问令牌鉴权，在完整上传后原子发布。同步口令与密钥留在客户端。 |

可选加密采用 scrypt 派生密钥和 AES-256-GCM。客户端校验交换目录身份与加密属性。文件夹同步按原文件版本核对，避免覆盖尚未同步的改动。 [网络同步](01-USER_GUIDE.md#157-使用网络同步)

### 4.5 存储约束

保存原件与来源。媒体放文件系统，数据库记录路径、元数据和校验。转写、摘要和索引可重建。二进制附件不入 Git。

## 5. UI 架构

### 5.1 布局与入口

| 区域 | 职责 |
| --- | --- |
| TitleBar、Ribbon | 切换知识库和工作模式，打开快速输入、活动侧栏、设置与帮助。 |
| Sidebar、MainContent | 按模式呈现知识库、写作分栏或阅读器。分栏各自保存视图模式。 |
| EditorFooter | 字数、保存状态、视图、版本与页面设置。 |
| PluginHost | 初始化插件，分发命令与快捷键，挂载插件贡献。 |
| UserGuide | F1、Ribbon 和帮助菜单入口。按需加载 `docs/01-USER_GUIDE.md`，目录锚点按 GitHub 规则生成。 |

### 5.2 导航与快捷键

`lib/knowledge/open-target.ts` 决定条目的打开模式。`openWikiTarget` 解析标题和块片段。`lib/plugins/keybindings.ts` 处理平台修饰键与冲突。编辑器消费的按键不进入全局分发。

### 5.3 样式与主题

组件使用 `*.module.scss`。运行时颜色和排版使用 CSS 变量，布局与过渡可使用 SCSS 变量。 [设计系统](../packages/desktop/src/render/styles/DESIGN_SYSTEM.md)

## 6. LaTeX 渲染链路

### 6.1 增量解析与渲染

```text
CodeMirror 事务 → LatexDocument → IncrementalLatexEngine.update
  → RenderPipeline.applyUpdate → measureDOMBlocks → HeightMap → ScrollSyncLock
```

| 入口 | 做法 |
| --- | --- |
| `latex-document.ts` | 接收事务前坐标的整批变更。通过 `text-buffer` 选用 Piece Table 或 Rope。 |
| `incremental-engine.ts` | 用 `block-segmenter` 切分前言与正文。复用未受影响块的 ID 和 AST。宏变化刷新正文渲染键，章节变化刷新目录块。 |
| `analysis.worker` | 使用同样的块边界增量分析诊断、结构和交叉引用。遇到结构未闭合等情况回退全文。大纲共用分析客户端。 |
| `render-pipeline.ts` | 保留未变块的 DOM。优先渲染可视区与 400 px 余量，其余 Worker 每批处理 64 块。不可用时回退低优先级主线程。 |
| `frame-scheduler.ts` | 按帧调度 DOM 提交，预算约 8 ms。内容提交或尺寸变化后，`measureDOMBlocks` 回写实测高度。 |

### 6.2 滚动同步

`HeightMap` 建立源码行、块与 DOM 位置映射。未实测的块等待后续测量。预览仅在真实输入后的 150 ms 窗口内反向同步源码。预览刷新与重新测量只由源码同步到预览。

### 6.3 编辑器调度

| 常量 | 值 | 用途 |
| --- | --- | --- |
| `LARGE_FILE_THRESHOLD`、`HUGE_FILE_THRESHOLD` | 50 KB、200 KB | 显示文档体量标识。 |
| `DEFAULT_DEBOUNCE_MS` | 150 ms | 预览刷新防抖。 |

### 6.4 实现约束

大文件用局部解析、可见区域优先和 Worker 调度，渲染保留完整内容。增量解析直接接收编辑器变更。公式由 `lib/math` 自研渲染。旧测量中，80 万字符文档改一段的增量分析约 9 ms，全文分析约 120 ms。

## 7. Markdown 写作链路

### 7.1 解析、保存与索引

```text
Markdown → TokenStreamTokenizer → TokenDocumentBuilder → ProseMirror
         → MarkdownSerializer → EditorModel 自动保存 → 引用与标签索引
```

保存后，`[[双链]]` 同步到 `links`，YAML `tags` 与条目标签双向同步。`aliases` 参与引用解析。旧版 HTML 在启动时由 `lib/knowledge/legacy-html-migration.ts` 迁移。 [解析器设计](04-MARKDOWN_PARSER.md)

### 7.2 视图与 LaTeX 补全

`TabGroup.view` 记录各栏的编辑、预览或分屏状态。Markdown 正文、公式源码框和 LaTeX 编辑器共用 `lib/editor/latex-completion.ts` 的命令数据。

### 7.3 分块渲染与历史测量

| 环节 | 做法 |
| --- | --- |
| 序列化 | 按不可变顶层块缓存。相邻同类列表交替使用标记符，保持分块与整体序列化等价。 |
| 布局 | 顶层块达 150 时启用 `content-visibility` 和 `contain-intrinsic-size`。 |
| 代码高亮 | 先显示源码，进入视口 800 px 范围后用 Prism 高亮。 |

| 历史样本（macOS、Node） | 数值 |
| --- | --- |
| 300 KB，10,000 块 | 解析 55 ms。冷序列化 27 ms，编辑一段后的增量序列化中位数 0.76 ms。 |
| 4,000 块，2,000 个脚注 | 解析约 22 ms，逐键输入 0.15 ms，保存 0.6 ms，重新编号约 11 ms。 |
| 1,000 个公式 | 渲染约 25 ms。 |
| 3,000 图谱节点、6,000 边 | Barnes–Hut（θ=0.9）单步约 3.7 ms。 |

## 8. 关键问题与根因记录

### 8.1 历史问题

| 现象 | 根因与处理 |
| --- | --- |
| LaTeX 大文件 OOM | 多份 AST 和过大缓存占用堆。保留单份块列表，复用未变化块。 |
| 预览位置不准，源码滚动被拉回 | 块标识缺失导致测量无效，预览重排触发反向事件。实测回写 `HeightMap`，以真实输入决定滚动方向。 |
| 数学环境样式或结构错误 | 排除页面的通用表格样式，使用 `math-env-handler.ts` 识别环境。补齐块属性与极限下标布局。 |
| 公式分组和正文结构错位 | 限定参数、空行、公式与同名环境的边界，列表只在本层切分。 |
| 交叉引用误报 | 未闭合公式按空行或关闭分组结束，避免吞入后续标签和文献。 |
| 保存 `.tex` 后变成 `.md` | 标题入口统一通过 `keepFileExtension` 保留后缀。 |
| 源码层级挡住点击，浅色文字不可见 | 收窄编辑器样式作用域，配色改用运行时主题变量。 |
| 插件启动延迟，主线程空转 | Worker 入口误判在 window 上互发消息。改用 `WorkerGlobalScope` 判断。 |
| 条目未进入 AI | UI 写 JSON，Agent 读 SQLite。改为共用 SQLite，AI 配置由主进程管理。 |
| 音频摘要失败 | 转写和摘要并发。同条目任务按优先级串行，失败后延迟重试。 |
| 全文搜索无结果 | FTS 引用了缺失列，`unicode61` 难以匹配中文子串。改用 trigram，短查询回退到 LIKE。 |
| 搜索摘要格式异常 | 修正摘要偏移，先转义正文再插入高亮标记。 |
| 快捷键同时触发编辑器和全局动作 | 全局分发尊重 `defaultPrevented`。 |
| YAML 标签恢复旧值 | 按文档已存状态计算编辑，按序保存，支持跨行数组。 |
| 定义列表、脚注保存后形态变化 | 保留列表松紧与脚注语义，修正解析和序列化往返。 |
| 补全误抢 Enter 或滚动 | 仅文本变化自动触发，合成输入结束再刷新，根据真实鼠标移动更新选中项，滚动限于面板。 |
| 关闭对话框时 Esc 无效 | 在对话框打开期间监听文档键盘事件。 |
| 打包残留已删除模块 | 子包和应用构建前清理旧产物。 |

### 8.2 基准测试

```bash
pnpm run benchmark
pnpm --filter @code-reader/diff-algorithm run benchmark
pnpm --filter @code-reader/syntax-parser-extras run benchmark
```

写作基准在 `lib/writing/benchmark.ts`，运行时监控在 `lib/writing/performance-monitor.ts`。记录输入规模、运行环境、方法和结果。

### 8.3 端到端测试

桌面 E2E 用临时用户数据目录，经 Chrome DevTools Protocol 操作构建产物并核对页面或数据库。场景与结果见 [桌面 E2E 说明](../packages/desktop/e2e/README.md) 和 [工作流](../.github/workflows/e2e.yml)。
