# Code Reader

Code Reader 是本地优先的个人知识库和写作工作台。把笔记、网页和 PDF 收进同一个知识库，用链接和属性整理资料，写作时直接引用原文。

[下载桌面版](https://github.com/fwx5618177/code-reader/releases/latest) · [快速上手](#2-快速上手) · [使用指南](docs/01-USER_GUIDE.md)

![写作工作台。左侧是文件列表，中间是 Markdown 编辑区，右侧是实时预览。](docs/screenshots/01-writing.webp)

截图来自实际运行的桌面版 `v0.2.1`，使用「城市散步手记」示例知识库。

## 1. 安装

按设备选择安装包。 [桌面版下载](https://github.com/fwx5618177/code-reader/releases/latest)

| 平台 | 下载与安装 |
| --- | --- |
| macOS · Apple 芯片 | 下载 `-mac-arm64.dmg`，打开后把应用拖入「应用程序」。 |
| macOS · Intel | 下载 `-mac-x64.dmg`，安装方式同上。 |
| Windows x64 | 运行 `-win-x64-setup.exe`，或直接运行便携版 `-win-x64-portable.exe`。 |
| Linux x64 | 给 `-linux-x86_64.AppImage` 添加执行权限后打开。Debian 和 Ubuntu 也可安装 `-linux-amd64.deb`。 |

`v0.2.1` 的 macOS 安装包使用临时签名。首次打开或更新的操作见 [安装说明](docs/01-USER_GUIDE.md#11-安装与启动)。iOS 和 Android 的构建与使用方式见 [移动端指南](packages/mobile/README.md)。

## 2. 快速上手

1. **打开资料目录。** 在标题栏左侧打开知识库菜单，选择 **打开文件夹知识库**。可以选一个空目录，也可以直接打开已有的 Obsidian 库。
2. **写第一篇笔记。** 点 **写作**，在文件侧栏点 **+ → Markdown**。输入 `[[` 可选择另一篇笔记，点 **参考** 查看引用关系。
3. **导入并摘录资料。** 把 PDF 拖入应用，或将 PDF 放进文件夹知识库。在 **阅读** 里打开文件，选中文字后点 **摘录到知识库**。
4. **随手记录和查找。** 用 `⌘N` 打开快速输入，按 `⌘Enter` 保存。用 `⌘P` 按名称或正文查找条目。Windows 和 Linux 用 `Ctrl` 对应 `⌘`。桌面端按 `F1` 打开完整指南。

## 3. 界面与用法

### 3.1 知识库

顶部切换到 **知识库**。左侧选文件夹或标签，中间浏览和筛选条目，右侧查看原始内容和关联。点 **快速收集** 可保存文字、网址和附件。

![知识库条目列表，右侧展示选中笔记的详情和原始内容。](docs/screenshots/02-knowledge.webp)

### 3.2 写作

顶部切换到 **写作**。Markdown 编辑器支持任务、表格、代码块、公式和双链，也能打开 `.tex` 和 `.txt` 文件。用底栏切换编辑、预览或分屏，用 **版本历史** 查看旧稿。

### 3.3 阅读

顶部切换到 **阅读**，从书架打开网页、PDF 或 EPUB。选中文字可以标注，也可以把摘录保存到知识库并保留来源。

![阅读工作台打开 PDF，正文保留高亮标记，右侧列出高亮记录。](docs/screenshots/03-reading.webp)

### 3.4 属性视图与画布

在写作侧栏点 **+ → Base 属性视图**，可以按笔记属性筛选、排序和分组。从清单里打开原文，也可以把视图嵌入 Markdown。

![Base 属性视图，按笔记属性列出路线、状态和预计用时。](docs/screenshots/04-bases.webp)

点 **+ → 画布**。把笔记、文本卡片和资料放到同一张画布上，用分组和连线整理思路。画布以 `.canvas` 文件保存。

![画布工作台，文本卡片和文件卡片通过连线组成散步计划。](docs/screenshots/05-canvas.webp)

## 4. 迁移、收集与同步

| 想做什么 | 从哪里开始 |
| --- | --- |
| 继续使用 Obsidian 库 | 直接打开原目录，编辑写回原文件。按需导入支持的书签、日记设置、外观和工作区布局。 [迁移指南](docs/01-USER_GUIDE.md#141-从其他笔记软件导入) |
| 每天写日记 | 在知识库侧栏打开 **日历**，选择日期。可按库配置日记目录、文件名和模板。 [日历与日记](docs/01-USER_GUIDE.md#63-日历与日记) |
| 从浏览器保存网页 | 安装剪藏扩展，选择正文、选区或链接，保存到收件箱或笔记。 [剪藏扩展](packages/web-clipper/README.md) |
| 用 AI 整理资料 | 在设置中配置模型，再使用转写、摘要、标签建议或知识库问答。 [AI 设置](docs/01-USER_GUIDE.md#7-配置-ai-服务) |
| 在多台设备使用同一知识库 | 文件夹知识库可通过共享目录或自建中继同步，可按目录和附件类型选择范围。 [同步指南](docs/01-USER_GUIDE.md#15-多设备同步) |

## 5. 从源码启动桌面端

需要 Git、Node.js 22 和仓库指定的 pnpm。安装依赖时会为 Electron 重建 SQLite 原生模块。

```bash
git clone https://github.com/fwx5618177/code-reader.git
cd code-reader
corepack enable
pnpm install
pnpm build:libs
pnpm --filter @code-reader/desktop run start
```

## 6. 文档

| 文档 | 内容 |
| --- | --- |
| [00 文档中心](docs/00-README.md) | 仓库结构、开发命令和发行流程 |
| [01 使用指南](docs/01-USER_GUIDE.md) | 操作步骤、快捷键和常见问题 |
| [02 产品范围与路线图](docs/02-PRODUCT.md) | 各平台能力和后续工作 |
| [03 技术架构](docs/03-ARCHITECTURE.md) | 模块、接口和数据流 |
| [04 Markdown 解析](docs/04-MARKDOWN_PARSER.md) | 解析模型和增量处理 |
