# Markdown 解析

共享包 `@code-reader/markdown-parser` 输出语法树、token 和源码位置，供编辑器、预览、索引和导出使用。 [包接口](../packages/markdown-parser/README.md)

- [1. 语法与解析输出](#1-语法与解析输出)
- [2. 编辑器接入](#2-编辑器接入)
- [3. 增量解析](#3-增量解析)
- [4. 回归验证](#4-回归验证)
- [5. 历史测量](#5-历史测量)

## 1. 语法与解析输出

### 1.1 支持的语法

| 范围 | 内容 |
| --- | --- |
| CommonMark 0.31.2 | 块级语法、行内语法、链接引用与 HTML5 命名字符引用。块级逐行跟踪打开的块，行内使用分隔符栈与方括号栈。 |
| GFM | 表格、任务列表、删除线和扩展自动链接，可选识别裸域名。 |
| 扩展语法 | 脚注、定义列表、`:::` 容器、高亮、插入、上下标、缩写、YAML 头部、排版替换、智能标点与 `{…}` 属性。 |
| 链接规范化 | 使用 Punycode 编码国际化域名，并对链接中的其他字符做百分号编码。自动链接的显示文字会还原。 |

### 1.2 输出与扩展接口

| 接口 | 用途 |
| --- | --- |
| `renderHtml` | 输出 HTML。默认禁用不安全链接，支持代码高亮回调、`langPrefix`、`xhtmlOut` 和自定义节点渲染。 |
| `inlineExtensions` | 通过触发字符与匹配函数注册行内语法。 |
| `blockExtensions` | 注册可跨行的叶子块。扩展可用于引用与列表，并控制是否打断段落。 |
| `TokenStreamTokenizer` | 输出扁平 token 流，`*_open` 和 `*_close` 成对出现，行内 token 位于 `children`。 |

块、行内节点、表格行与单元格的位置都使用源码中的绝对偏移，计入引用标记、列表缩进等前缀。

## 2. 编辑器接入

### 2.1 桌面往返

```text
Markdown 原文
  → TokenStreamTokenizer（preserveSource 与桌面扩展语法）
  → TokenDocumentBuilder（ProseMirror 文档）
  → MarkdownSerializer（按顶层块缓存）
  → Markdown 保存
```

- 打开或切换视图时把 token 转成 ProseMirror 节点。输入直接更新文档模型，保存时只序列化改动的顶层块。
- `preserveSource` 保留脚注、缩写定义的位置。独立 YAML 属性块同步 `tags`，并为双链提供 `aliases`。
- `lib/markdown/syntax-extensions.ts` 注册公式、双链和嵌入。视频由渲染层按附件扩展名识别。

### 2.2 移动端与文本索引

移动端确认可无损往返后开放格式编辑。桌面大纲与链接索引按文档 ID（`env.key`）增量解析。 [写作链路](03-ARCHITECTURE.md#7-markdown-写作链路) · [移动端说明](../packages/mobile/README.md)

## 3. 增量解析

### 3.1 语法树

`IncrementalCommonMarkParser` 从编辑前的稳定顶层块重解析，到编辑后仍对齐的旧块处停止。复用后续块并更新偏移，重新编号脚注。链接引用、缩写、脚注定义或 YAML 边界变化时回退全文。

### 3.2 逐行 token

`IncrementalEditParser` 逐行解析。`parseMarkdownStream` 接收 `AsyncIterable<string>` 并同步处理每个分块。编辑器使用语法树级模型。

## 4. 回归验证

| 检查 | 方法 |
| --- | --- |
| 规范一致性 | `commonmark-spec.test.ts` 读取 `__tests__/fixtures/commonmark-0.31.2.json`，逐例比较 `renderHtml` 结果。 |
| token 与扩展语法 | `token-stream.test.ts`、`syntax-extension-tokens.test.ts` 与冻结的参照输出逐项比较。 |
| 编辑器往返 | 桌面 `lib/markdown/__tests__` 覆盖表格、任务、块引用、YAML、脚注等，检查保存内容与原文是否一致。 |
| 增量语法树 | 在随机位置插入、删除和替换文本，将增量输出与全文解析逐节点对照。 |
| 性能 | 使用约 90 万字符的固定文档，分别测量语法树、token 与编辑器分词，各运行 7 次取中位数。 |

## 5. 历史测量

| 项目 | 记录 |
| --- | --- |
| CommonMark 0.31.2 | 652 个规范样例与预期 HTML 一致。 |
| 解析耗时 | Node 24、Apple Silicon，约 91 万字符的混合文档解析语法树约 79 ms，生成语法树及 token 约 110 ms。约 93 万字符的编辑器分词记录约 40 ms。 |
| 随机编辑 | 40 组文档、每组 1,500 次、两种选项，共 12 万次编辑与全文解析一致，约 87% 的编辑复用其余顶层块。 |
| 桌面大纲 | 含 1,500 个小节的文档中，逐键输入含渲染往返的中位数约 26 ms。 |
