# 文档中心

安装与源码启动见 [项目 README](../README.md)。

## 1. 阅读顺序

| 顺序 | 文档 | 内容 |
| --- | --- | --- |
| 01 | [使用指南](01-USER_GUIDE.md) | 桌面端操作。应用内按 F1 打开。 |
| 02 | [产品范围与路线图](02-PRODUCT.md) | 产品范围、平台能力和后续工作。 |
| 03 | [技术架构](03-ARCHITECTURE.md) | 代码入口、数据流和历史问题。 |
| 04 | [Markdown 解析](04-MARKDOWN_PARSER.md) | 解析模型、编辑器往返、增量解析与验证方法。 |
| 扩展 | [移动端说明](../packages/mobile/README.md) | iOS、Android 使用与发行。 |

## 2. 仓库结构

子包位于 `packages/`。命令见各包的 `package.json`。

### 2.1 应用、扩展与服务

| 子包 | 职责 |
| --- | --- |
| [desktop](../packages/desktop) | Electron 桌面端。主进程提供本地资源和系统接口，渲染进程提供工作台、编辑器和插件运行时。 |
| [mobile](../packages/mobile/README.md) | iOS 和 Android 文件夹知识库与 Capacitor 原生桥接。 |
| [web-clipper](../packages/web-clipper/README.md) | 浏览器剪藏扩展及外部消息收集入口。 |
| [sync-relay](../packages/sync-relay/README.md) | 自建同步中继，支持账号和设备授权。 |
| [site-host](../packages/site-host/README.md) | 自建笔记站点托管、版本发布和访问控制。 |

### 2.2 共享业务与编辑器库

| 子包 | 职责 |
| --- | --- |
| [reading-formats](../packages/reading-formats) | 附件类型识别、电子书解析和 PDF 阅读辅助。 |
| [vault-search](../packages/vault-search) | 知识库查询语法、搜索 Worker 和本机持久化索引。 |
| [vault-sync](../packages/vault-sync) | 文件夹知识库同步协议、版本比较与冲突处理。 |
| [vault-views](../packages/vault-views) | 桌面和移动端共用的画布、Bases、书签和图谱。 |
| [markdown-parser](../packages/markdown-parser/README.md) | CommonMark / GFM 解析、扩展语法、HTML 渲染和增量处理。 |
| [syntax-parser](../packages/syntax-parser/README.md) · [syntax-parser-extras](../packages/syntax-parser-extras/README.md) | LaTeX 解析与编辑器语言配置，以及按需引入的语言注册、Lezer 增量解析和高亮工具。 |
| [format-parser](../packages/format-parser/README.md) | LaTeX 交叉引用与元数据、无扩展名文档类型识别。 |
| [autocomplete-service](../packages/autocomplete-service/README.md) · [autocomplete-service-extras](../packages/autocomplete-service-extras/README.md) | 补全提供者和 CodeMirror、ProseMirror、文本框接入。 |
| [fuzzy-match-algorithm](../packages/fuzzy-match-algorithm/README.md) | 补全、拼写建议所用的编辑距离、模糊评分和前缀查找。 |
| [diff-algorithm](../packages/diff-algorithm/README.md) · [diff-algorithm-extras](../packages/diff-algorithm-extras/README.md) | 文本与二进制差分、缓存和 Worker，以及按需引入的差分算法。 |
| [search-service](../packages/search-service/README.md) | 全文倒排索引、文件内容搜索和模糊匹配。 |
| [text-buffer](../packages/text-buffer/README.md) | Piece Table、Rope 和 Gap Buffer 文本存储结构。 |
| [plugin-system](../packages/plugin-system/README.md) · [plugin-system-extras](../packages/plugin-system-extras/README.md) | 插件贡献点、依赖解析和生命周期，以及可选的同进程插件工具。 |
| [test-support](../packages/test-support/README.md) | 测试共用工具和耗时预算。 |

模块索引见 [桌面算法总览](../packages/desktop/src/render/lib/ALGORITHMS_README.md) 和 [设计系统](../packages/desktop/src/render/styles/DESIGN_SYSTEM.md)。

## 3. 开发命令

在仓库根目录执行。首次安装见 [从源码启动桌面端](../README.md#23-从源码启动桌面端)。

### 3.1 整个工作区

| 命令 | 用途 |
| --- | --- |
| `pnpm run build:libs` | 按依赖顺序构建定义了 `build` 的子包，跳过 desktop。 |
| `pnpm run typecheck` | 执行各子包的类型或语法检查。 |
| `pnpm test` | 运行提供 `test` 的子包。 |
| `pnpm run benchmark` | 运行提供 `benchmark` 的子包。 |

### 3.2 单个子包

格式为 `pnpm --filter <包名> run <脚本>`。

| 操作 | 示例 |
| --- | --- |
| 桌面开发 | `pnpm --filter @code-reader/desktop run dev` |
| 桌面构建 | `pnpm --filter @code-reader/desktop run build` |
| 构建差分库 | `pnpm --filter @code-reader/diff-algorithm run build` |
| 持续编译差分库 | `pnpm --filter @code-reader/diff-algorithm run dev` |
| 测试文本存储包 | `pnpm --filter @code-reader/text-buffer run test` |
| 测量差分库 | `pnpm --filter @code-reader/diff-algorithm run benchmark` |

构建桌面端及其依赖用 `pnpm -r --filter '@code-reader/desktop...' run build`。

### 3.3 桌面打包

先运行 `pnpm run build:libs`。打包脚本依次执行 Vite 构建、`scripts/stage-app.mjs` 和 electron-builder。

| 脚本 | 产物 |
| --- | --- |
| `pnpm --filter @code-reader/desktop run pack` | 未压缩的应用目录。 |
| `pnpm --filter @code-reader/desktop run dist:mac` | macOS DMG 和 ZIP，支持 arm64 与 x64。 |
| `pnpm --filter @code-reader/desktop run dist:win` | Windows x64 安装版和便携版。 |
| `pnpm --filter @code-reader/desktop run dist:linux` | Linux x64 AppImage 和 DEB。 |

产物位于 `packages/desktop/release/`。 [桌面打包配置](../packages/desktop/electron-builder.json)

## 4. 持续集成与发布

### 4.1 持续集成

CI 在推送 main 和提交 PR 时构建共享依赖，运行类型检查、单元测试与基准测试。性能测试的耗时预算由 `PERF_BUDGET_SCALE` 设置。 [CI 工作流](../.github/workflows/ci.yml) · [测试工具](../packages/test-support/README.md)

桌面 E2E 在 macOS 运行器中执行，失败时上传截图。 [E2E 工作流](../.github/workflows/e2e.yml) · [场景和运行命令](../packages/desktop/e2e/README.md)

### 4.2 桌面发行

发行流程覆盖 Apple 芯片和 Intel 版 macOS、Windows x64 及 Linux x64。工作流会启动打包应用并校验 SQLite 读写。两种 macOS 架构共用一份 `latest-mac.yml`，Intel 版在单独的 Intel 运行器上验证。

手动触发时填写版本号，例如 `0.3.0-beta.1`。默认上传 `validated-release` 产物。推送 `v*` 标签或在手动触发时勾选发布，产物会先上传到草稿，全部完成后公开。有预发布后缀的版本会标记为预发布版。

`packages/desktop/scripts/prepare-release.mjs` 校对安装包版本及更新索引中的 SHA-512，并生成 `SHA256SUMS.txt`。Windows NSIS 更新索引指向安装版，便携版单独分发。

macOS 签名使用 `CSC_LINK`、`CSC_KEY_PASSWORD`，公证使用 `APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID`。Windows 签名使用 `WIN_CSC_LINK`、`WIN_CSC_KEY_PASSWORD`。 [桌面发行工作流](../.github/workflows/release.yml)

### 4.3 移动端发行

iOS 和 Android 使用独立的 **Mobile release** 工作流，需要配置对应商店账号、签名和上传凭据。 [Mobile release 工作流](../.github/workflows/mobile-release.yml) · [移动端发行说明](../packages/mobile/README.md#商店发行)
