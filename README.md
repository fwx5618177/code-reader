# Code Reader

Code Reader 是本地优先的个人知识库、写作编辑器和工作台。可以收集网页、录音和文件，用 AI 辅助整理，以 Markdown 或 LaTeX 写作，并阅读和摘录网页、PDF 与 EPUB。文件夹知识库可使用可选加密的跨设备同步。

## 1. 工作台

| 模式 | 主要用途 |
| --- | --- |
| 知识库（⌘1） | 快速记录文字、录音、图片、文件和网址。可用标签、文件夹、搜索和双向链接组织内容，并让 AI 辅助转写、摘要和问答。 |
| 写作（⌘2） | 编辑 Markdown、LaTeX 和纯文本。支持表格、代码块、公式、分栏和版本历史。 |
| 阅读（⌘3） | 阅读网页、PDF 和 EPUB，将高亮与摘录保存到知识库并保留来源。 |

## 2. 安装与启动

### 2.1 桌面端

桌面发行流程支持 Apple 芯片和 Intel 版 macOS、Windows x64 及 Linux x64。按平台和架构选择安装包。应用内按 **F1** 可打开使用指南。 [下载发布版本](https://github.com/fwx5618177/code-reader/releases) · [安装说明](docs/01-USER_GUIDE.md#11-安装与启动)

### 2.2 移动端

iOS 和 Android 提供本地文件夹知识库。可以编辑笔记、阅读附件，并从系统分享菜单收集内容。 [使用与构建说明](packages/mobile/README.md)

### 2.3 从源码启动桌面端

需要 Git、Node.js 22 和仓库指定的 pnpm 版本。安装依赖时，桌面包会重建 Electron 使用的 SQLite 原生模块。

```bash
git clone https://github.com/fwx5618177/code-reader.git
cd code-reader
corepack enable
pnpm install
pnpm build:libs
pnpm --filter @code-reader/desktop run start
```

开发模式、包级命令和打包步骤见文档中心。 [开发命令](docs/00-README.md#3-开发命令)

## 3. 文档

1. [使用指南](docs/01-USER_GUIDE.md)
2. [产品范围与路线图](docs/02-PRODUCT.md)
3. [技术架构](docs/03-ARCHITECTURE.md)
4. [Markdown 解析](docs/04-MARKDOWN_PARSER.md)
5. [移动端说明](packages/mobile/README.md)

仓库结构、模块入口和发布流程见 [文档中心](docs/00-README.md)。
