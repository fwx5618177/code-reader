# Code Reader 网页剪藏

用 Chrome、桌面 Firefox、macOS Safari 或 iOS Safari 的扩展按钮预览并保存网页正文、文字选区或原始链接。剪藏进入同一设备的 Code Reader 收件箱，从那里选择要导入的知识库。

## 构建与安装

在仓库根目录使用 Node.js 22 或更新版本构建。

```sh
pnpm install --frozen-lockfile
pnpm --filter @code-reader/web-clipper build
```

构建产物位于 `packages/web-clipper/dist`。

- **Chrome**。在 `chrome://extensions` 开启「开发者模式」，用「加载已解压的扩展程序」选择 `unpacked` 目录。也可先解压 `code-reader-web-clipper.zip`。
- **桌面 Firefox 140 及以上**。打开 `about:debugging#/runtime/this-firefox`，点「临时载入附加组件」，选择 `code-reader-web-clipper-firefox.zip` 或 `firefox-unpacked/manifest.json`。临时安装只在当前浏览器会话中有效。持久安装需要 Mozilla 签名的发行包。
- **macOS Safari 18.4 及以上**。源码打包使用提供 `safari-web-extension-packager` 的 Xcode，本构建已用 Xcode 26.1.1 验证。运行 `pnpm --filter @code-reader/web-clipper package:safari`，打开生成的 `dist/Code Reader Web Clipper.app`，再到「Safari 浏览器 → 设置 → 扩展」启用剪藏。开发构建可能需要在「开发者」中允许未签名扩展。网页资源 ZIP 可用于查看弹窗，保存剪藏需要安装配套 macOS 应用中的扩展。 [Apple 安装指南](https://developer.apple.com/documentation/safariservices/running-your-safari-web-extension)
- **iOS 和 iPadOS 15.4 及以上**。`ios-safari-unpacked` 是移动应用中 Safari 扩展的构建资源。安装和导入方法见[移动端使用说明](../mobile/README.md#从-ios-safari-剪藏)。

### 桌面端配对

1. 在 Code Reader 桌面端的网页剪藏设置中启用接收并生成配对码。
2. 打开网页，在浏览器工具栏点 Code Reader 扩展并粘贴配对码。要剪藏选区，请先在网页上选中文字。
3. 复核或编辑标题与 Markdown，点击「保存到收件箱」。桌面端回执到达后，扩展会显示保存成功。
4. 在 Code Reader 的剪藏收件箱选择新建笔记、添加到已有笔记或写入今日日记。[保存方式](../../docs/01-USER_GUIDE.md#941-从浏览器剪藏)

Safari 在普通窗口中运行扩展。扩展通过原生消息把剪藏交给配套应用，由它连接同一台 Mac 上配对的 Code Reader。

### Telegram、企业微信和设备文本

这些收集器与开启剪藏接收的桌面应用运行在同一台设备上。通过环境变量 `CODE_READER_CAPTURE_PAIRING` 传入当前配对码。收到的文字进入已有剪藏收件箱，可以选择位置后写入知识库。

- **Telegram**。给脚本配置 `CODE_READER_TELEGRAM_BOT_TOKEN` 和逗号分隔的 `CODE_READER_TELEGRAM_USER_IDS`，再运行 `node packages/web-clipper/scripts/telegram-capture.mjs`。收集指定用户在私聊中发送的文字、网址或附件说明。 [Telegram Bot API](https://core.telegram.org/bots/api#getupdates)
- **企业微信**。配置 `CODE_READER_WECOM_TOKEN`、`CODE_READER_WECOM_AES_KEY`、`CODE_READER_WECOM_CORP_ID`、`CODE_READER_WECOM_AGENT_ID` 和 `CODE_READER_WECOM_USER_IDS`，运行 `node packages/web-clipper/scripts/wecom-capture.mjs`。将自建应用的 HTTPS 回调反向代理到本机 `127.0.0.1:43221/wecom`。收集指定成员的文本和链接。
- **设备导出**。对能导出 UTF-8 文本或 Markdown 的设备，可以运行 `node packages/web-clipper/scripts/capture-export.mjs 导出文件 来源网址` 将正文送到桌面收件箱。设备照片或录音也可通过手机系统分享进入移动端收件箱。

## 剪藏模板

在扩展弹窗点 **模板管理**，设置标题、Markdown 正文、默认剪藏方式和可选的保存目标。模板保存于当前浏览器扩展，iOS Safari 和桌面扩展都可使用。可以复制导出的 JSON，在另一浏览器中导入。

- 每行写一条匹配规则。同一模板的任意一条命中即可应用，列表中首个命中的模板优先。可使用 `https://example.com/guides`（指定站点和路径）、`example.com/guides`（指定域名和路径）、`*.example.com/guides`（子域名）或 `schema:Article`（页面 JSON-LD 类型）。
- 留空的规则用于手动选用。自动匹配失败时使用原样剪藏。弹窗还可切换模板或手动改用「原样剪藏」。
- 模板可插入 `{{title}}`、`{{url}}`、`{{hostname}}`、`{{author}}`、`{{description}}`、`{{publishedAt}}`、`{{siteName}}`、`{{date}}`、`{{mode}}` 和 `{{content}}`。`{{content}}` 使用当前选择的正文或选区，链接方式下为空。模板生成后仍可编辑预览，确认保存时保留原始来源。
- **保存目标**可以预设新建笔记的目录、已有笔记，或今日日记。目录和笔记使用知识库内的相对路径，例如 `资料/网页` 或 `资料/阅读摘录.md`。新建笔记的目录留空表示知识库根目录。已有笔记和日记可预设文首或文末。扩展发送后，收件箱会显示建议，可修改后再确认。建议路径在当前知识库找不到时，需要重新选择。

例如，标题模板可填 `{{title}}｜{{siteName}}`，正文模板可填：

```md
- 来源：[原网页]({{url}})
- 作者：{{author}}

{{content}}
```

### 筛选器与条件

在标题或 Markdown 模板中，用 `|` 依次处理变量值，用 `:` 传入参数。参数是文本时加引号。

- **整理文字**。`{{author|trim|upper}}` 去掉首尾空白并转成大写。`lower` 转成小写，`capitalize` 将首字大写并将其余文字转成小写。`{{title|replace:"原":"新"}}` 按字面替换文字。
- **截取内容**。`{{description|truncate:100}}` 将简介限制为 100 个可见字符，默认省略号计入长度。`{{description|truncatewords:20}}` 按空白分隔的词截取。两者都可用第二个参数指定结尾，用 `:""` 省去省略号。
- **缺少信息时补值**。`{{author ?? "佚名"}}` 和 `{{author|default:"佚名"}}` 都会在作者为空或只有空白时使用备用文字。
- **格式化日期**。`{{publishedAt|date:"YYYY-MM-DD"}}` 将 ISO 日期或时间按 UTC 格式化。空值或无效日期产生空文本。可用 `YYYY`、`YY`、`MM`、`M`、`DD`、`D`、`HH`、`mm`、`ss`，方括号内的文字照常保留。
- **整理地址和文本**。`encode_uri` 和 `decode_uri` 对单个 URL 组成部分做百分号编码与解码。`{{content|indent:2}}` 给每个非空行缩进两个空格。`{{title|safe_name}}` 将标题整理成适合文件名的文字。

`{% if 条件 %}` 开始一个条件块，`{% endif %}` 结束。`{% elseif 条件 %}` 和 `{% else %}` 可以省略。条件块可以嵌套。直接判断一个变量时，有非空白内容即为真。条件与回退都把字面量 `false` 和 `0` 视为空值。可以用 `not`、`and`、`or` 和括号组合条件，也可使用 `==`、`!=`、`<`、`<=`、`>`、`>=` 和 `contains` 进行比较。`contains` 区分大小写。

以下正文模板优先显示作者，缺少作者时显示站点，只在剪藏正文或选区且页面提供简介时加入简介。

```md
- 来源：[原网页]({{url}})
{% if author %}
- 作者：{{author|trim}}
{% elseif siteName %}
- 站点：{{siteName}}
{% else %}
- 作者：佚名
{% endif %}
{% if mode == "article" or mode == "selection" %}
{% if description %}
> {{description|truncate:100}}
{% endif %}
{% endif %}

{{content}}
```

### 网页选择器与循环

网页选择器使用 CSS 语法，从当前标签页的可见元素和公开属性中提取素材。

- `{{selector:.product-title}}` 读取元素的文本。多个结果按网页顺序用 `, ` 连接，可用 `{{selector:.source|join:" / "}}` 指定分隔符。
- `{{selector:a.source?href}}` 读取链接地址。用 `?属性名` 指定公开属性，例如链接的 `href`、图片的 `alt` 或网页描述的 `content`。复杂的选择器可加引号，属性后缀写在引号外，例如 `{{selector:".article a"?href}}`。
- `{{selectorHtml:.summary}}` 将元素的内容清理并转成 Markdown，保留支持的强调和链接。多条结果之间用空行分隔。
- 支持标签、类、ID、常见结构伪类和普通组合符。表单字段、编辑中的内容和隐藏内容不会进入结果。`href` 和 `src` 返回可用的 HTTP(S) 地址。每份模板最多读取 20 个不同的网页字段，包括选择器、`meta` 和 `schema`。

用 `{% set 名称 = 表达式 %}` 保存一个值，之后可以在当前标题或 Markdown 模板中引用。用 `{% for 条目 in 表达式 %}` 和 `{% endfor %}` 按顺序处理多条结果。循环内可以嵌套条件，没有匹配结果时会跳过循环体。`loop.index` 从 1 开始计数，`loop.index0` 从 0 开始。还可以使用 `loop.first`、`loop.last` 和 `loop.length`，或用 `items[loop.index0]` 从另一个结果列表读取同一位置的值。

以下示例在有作者时加上作者，逐条列出参考链接的可见文字，再加入网页摘要。

```md
{% set byline = selector:.author|trim %}
{% if byline %}
- 作者：{{byline}}
{% endif %}
{% for link in selector:".references a" %}
{% if link %}
- {{link}}
{% endif %}
{% endfor %}

{{selectorHtml:.summary}}
```

### 结构化数据与命名元数据

`meta` 读取网页 `<meta>` 元素的 `content`。按该标签使用的属性选择写法，例如 `{{meta:name:description}}`、`{{meta:property:og:title}}` 或 `{{meta:itemprop:genre}}`。可用 `{{meta:property:og:title ?? title}}` 在缺少分享标题时保留普通网页标题。

`schema` 读取当前页面内嵌的 Schema.org JSON-LD。扩展在本地解析常见简写类型和嵌套字段，也可通过 `@id` 读取本页声明的关联记录。远程 JSON-LD 上下文与跨站记录不在提取范围内。

- `{{schema:@Product:offers.price}}` 读取指定类型记录中的嵌套属性。省略 `@类型:` 时可按字段查找，例如 `{{schema:author}}`。
- `{{schema:@Article:author[0].name}}` 读取数组首项的名字。`{{schema:author[*].name|join:", "}}` 读取并合并作者姓名。
- 结构化数组可以保留对象供循环逐项使用，例如通过 `writer.name` 读取作者字段。数字和布尔值可用于条件，缺失字段可用 `??` 补值。

以下模板读取网页分享标题，只在价格达到 10 时显示价格，并依次列出文章作者。

```md
- 标题：{{meta:property:og:title ?? title}}
{% if schema:@Product:offers.price >= 10 %}
- 价格：{{schema:@Product:offers.price}}
{% endif %}
{% for writer in schema:@Article:author %}
{% if writer.name %}
- 作者：{{writer.name}}
{% endif %}
{% endfor %}
```

匹配规则里可填 `schema:Article` 自动选择模板。模板内用 `{{schema:@Article:author}}` 读取字段。 [变量语法参考](https://obsidian.md/help/web-clipper/variables)

### AI 提示词

在标题或 Markdown 模板中填写 `{{prompt:"归纳三条主要观点"}}`，也可写 `{{"用一句话总结"|prompt|trim}}`。同一条提示词在模板中只生成一次。导入或手动编写只含引号的提示词时，可在 **AI 提示词设置** 启用引号简写。模型答案按文本插入，保留换行，并可在预览中继续修改。

弹窗会显示提示词、目标模型和服务地址，以及可以编辑的发送内容。点 **确认发送并生成** 才会向模型送出正文。可以点 **跳过 AI** 继续处理剪藏。默认输入取当前剪藏的正文或选区，缺少正文时使用网页简介或标题。可以设置输入模板，例如 `{{selectorHtml:.summary}}` 只发送网页摘要区域。 [Obsidian Interpreter](https://obsidian.md/help/web-clipper/interpreter)

Chrome、Firefox 和 macOS Safari 使用已配对的 Code Reader 桌面端及其默认 AI 模型。iOS 在 Code Reader 的 **AI 设置** 中保存 **允许 Safari 剪藏使用当前 AI** 后，即可在 Safari 弹窗确认生成。模型凭据由 Code Reader 管理。

## 网页内容与配对数据

网页内容在打开扩展时读取。某些浏览器内置页面和限制扩展访问的网页无法读取正文。图片保留为原始链接，图片文件不会随剪藏下载。

配对码保存在当前浏览器配置的扩展存储中。点击保存时，扩展将所选内容、网址和配对凭据发送到配对码指定的本机端口。Firefox 的安装权限会列出这些用途，扩展只在普通窗口中运行。

Safari 的本机构建包含 Apple 芯片和 Intel 两种架构，正式分发需要 Apple 签名流程。 [Apple 打包指南](https://developer.apple.com/documentation/safariservices/packaging-a-web-extension-for-safari)

## 验证

```sh
pnpm --filter @code-reader/web-clipper test
pnpm --filter @code-reader/web-clipper typecheck
pnpm --filter @code-reader/web-clipper test:chrome
pnpm --filter @code-reader/web-clipper test:firefox
pnpm --filter @code-reader/web-clipper test:safari
```

Chrome 测试使用一次性浏览器配置和本地示例网页，需要支持 `Extensions.loadUnpacked` 和 `Extensions.triggerAction` 的 Chromium 版本。macOS 默认使用系统应用目录中的 Chrome，其他系统默认使用 `chromium`。可用 `CHROME_PATH` 指定浏览器可执行文件。

Firefox 测试使用一次性浏览器配置、本地示例网页和 geckodriver。可用 `FIREFOX_PATH` 指定 Firefox，可用 `GECKODRIVER_PATH` 指定 geckodriver。先运行构建，再运行浏览器测试。

Safari 测试通过 macOS 15.4 或以上的系统 WebKit 和 Xcode 启动隔离的扩展弹窗，覆盖桌面和移动版本的网页采集与原生消息。移动版测试调用实际的 Swift 处理器写入临时收件箱。桌面端已构建时，可运行 `pnpm --filter @code-reader/desktop exec node e2e/browser-clipper.mjs --safari` 验证写入真实桌面知识库的流程。`--chrome` 和 `--firefox` 则运行各自的浏览器验收。
