# Code Reader 移动端

用 iOS 或 Android 的系统文件选择器打开本地知识库。界面可搜索标题和正文、创建 Markdown、编辑和预览笔记，以及打开双向链接和查看反向链接。支持作为文本打开 UTF-8 的 `.md`、`.markdown`、`.mdown`、`.mkd`、`.txt`、`.text`、`.tex`、`.latex`、`.ltx` 文件。

编辑直接保存到选中的目录，并保留原有 BOM 和未改动处的换行。应用会记住已授权目录，重启后恢复访问。如果磁盘版本在编辑期间有变化，可以查看磁盘版本，再将草稿另存为冲突副本。未保存的草稿也会写入应用的本机存储。

笔记可以嵌入图片、音频和视频，也能直接打开原目录中的 PDF 和 EPUB。阅读界面支持页码和章节跳转、记住阅读位置，并把带来源位置的摘录保存为原目录中的 Markdown。音视频格式取决于设备的解码能力。

## 从其他应用收集资料

1. 在浏览器、文件管理器或其他支持分享的应用里，打开系统分享菜单并选择 **Code Reader**。iOS 在分享扩展中点 **存入收件箱**，完成后打开 Code Reader。
2. 在知识库首页打开 **分享收件箱**，选中一项分享。即使还没授权知识库目录，也可以先接收分享，保存时再选目录。
3. 核对收到的网址、文字和附件，修改笔记标题或选择子目录，点 **保存到知识库**。应用会记录收到的来源网址、时间与正文，并将原始附件保存在笔记旁边的附件文件夹。笔记名称带有分享记录标识，便于区分同名资料。

保存成功后会打开笔记。保存中断时，可在收件箱继续写入原先选定的位置。如果目标文件被其他应用改动，先检查该文件再重试。浏览器分享的内容取决于浏览器提供的是网址、选中文字还是文件。附件预览和同步范围见[文件支持](#同步到桌面)。

## 录音与笔记

1. 在知识库首页或打开的 Markdown 笔记中点 **开始录音**，按系统提示授权麦克风。
2. 点 **停止录音**，应用将原始 M4A 保存到本机收件箱，并打开保存面板。应用离开前台时会停止录音并尝试保存。若暂时保存失败，可在返回应用后点 **重试保存录音**。
3. 从首页录音时，可以选择目录并保存为新笔记。从笔记内录音时，可用 **添加到当前笔记** 在原文末尾追加可播放的录音。若原笔记正在被外部编辑，保存时会请你核对后重试。

原始音频保存在笔记旁的附件目录，可随文件夹知识库同步。

在附件阅读页或笔记内的播放器点 **转写录音**。在 **设置 AI 服务** 中填写服务方提供的转写模型，确认服务地址与模型后点 **发送并转写**。应用把该音频的原始字节发给配置的服务。转写结果可以先修订，再另存为 Markdown 笔记，或者从笔记内发起时追加到当前笔记。结果带有可播放的原始音频引用，并可继续用 **AI 摘要** 整理。

## 日记

在知识库首页点击 **日记**。月历会标记已有日记，可以选中某天打开，也可以从本月历史列表跳转。在 **日记设置** 可以填写日记目录、日期格式和 Markdown 模板路径。默认使用知识库根目录的 `日记 YYYY-MM-DD.md`。例如目录 `日志` 配上格式 `YYYY/MM/YYYY-MM-DD`，日记按年、月归档。设置按知识库保存在手机上。 [格式与模板](../../docs/01-USER_GUIDE.md#63-日历与日记)

打开 Obsidian 原目录后，可在同一表单点击 **读取 Obsidian 日记设置**，预览并保存受支持的日期格式、目录和模板。读取使用默认 `.obsidian` 配置目录，原配置文件保持原样。

## 从 iOS Safari 剪藏

1. 安装包含 Safari 扩展的已签名 Code Reader iOS 应用。在 Safari 的页面菜单中打开「管理扩展」，启用 **Code Reader 网页剪藏**。需 iOS 或 iPadOS 15.4 及以上。[Apple 扩展使用说明](https://support.apple.com/guide/iphone/get-extensions-iphab0432bf6/ios)
2. 在普通浏览窗口打开网页，选择 **Code Reader 网页剪藏**。可预览并修改网页正文或已选文字，也可以只保存网页链接。点 **保存到收件箱**，剪藏直接进入同一台设备的 Code Reader。
3. 回到 Code Reader，在 **分享收件箱** 选择网页剪藏。可以选择目录新建笔记，或写入已有 Markdown、今日日记。写入已有笔记或日记时可选文首或文末，文首写在 YAML 属性之后。当天还没有日记时，应用按当前知识库的日记设置创建它。应用保留完整 Markdown、来源地址、剪藏方式和时间。

经常剪藏同一网站时，可在弹窗的 **模板管理** 配置匹配规则、标题和正文格式，以及建议保存目标。回到收件箱后可确认或修改建议。[剪藏模板](../web-clipper/README.md#剪藏模板)

含 AI 提示词的模板可以在发送到收件箱前生成摘要等文字。先在 Code Reader 的 **AI 设置** 开启并保存 **允许 Safari 剪藏使用当前 AI**，再到 Safari 弹窗核对模型和将发送的材料。关闭此开关会撤销扩展访问当前模型凭据的授权。 [AI 提示词示例](../web-clipper/README.md#ai-提示词)

## 文件夹与文件整理

- 从「根目录」逐层浏览已有文件夹。空文件夹也会列出。「全部文件」查看所有目录下的文件，搜索仍覆盖整个知识库。
- 点文件夹加号创建子目录。已有目录中的「新建」会在当前目录创建笔记、画布或 Base。
- 点文件或文件夹右侧的「…」选择重命名或移动。移动文件夹会一并移动子目录和原件，PDF 和 EPUB 的本机阅读位置也会跟随文件。目标目录中已存在同名项目时，可以换名称或位置后再试。
- 重命名和移动会更新可解析的 Markdown 双链、普通链接、引用定义、嵌入及 Canvas 文件引用。引用文件已在外部修改或有待保存的草稿时，知识库会列出待核对的文件。

### 回收站

- 在文件或文件夹的「…」菜单选择「回收」，确认后原件和子目录会移入当前知识库的 `.trash`。同步收到的删除也能在回收站查看。
- 点知识库文件夹旁的回收站图标，可恢复到原位置或另选目录。目标已有同名内容或未保存草稿时，恢复会停下来。恢复到原路径后，指向该路径的链接可以继续使用。
- 旧回收记录需要选择恢复目录。iOS 可以识别桌面端以 UUID 为文件名前缀的旧记录，Android 支持旧移动端的 UUID 子目录记录。回收站随各设备的本地知识库保存，恢复后的原文件进入正常同步流程。

## 搜索与原文定位

- 输入多个词可查找同时包含这些词的文件。双引号表示短语，`OR` 表示任意一个条件，前置 `-` 排除条件。可用 `file:`、`path:` 和 `content:` 限定范围，例如 `path:项目 (预算 OR 报价) -草稿`。
- Markdown 支持用 `tag:#项目` 查找正文或 YAML 中的标签及子标签。用 `[状态]` 检查属性是否存在，`[状态:(待定 OR 进行中)]` 匹配属性值，`[分值:>=80]` 比较数值，`[日期:<2026-12-31]` 比较 ISO 日期，`[备注:null]` 查找值为 null 的属性。
- 用 `line:(预算 风险)` 限定同一行。Markdown 还支持 `block:` 限定同一块、`section:` 限定同一章节，以及 `task:`、`task-todo:`、`task-done:` 查找全部、未完成或已完成任务。这些条件可以与路径、标签及属性组合使用。
- 用 `/表达式/` 搜索正则，例如 `content:/待办[0-9]+/i`。支持 `i`（忽略大小写）、`m`（多行锚点）和 `s`（点号匹配换行），语法遵循 RE2，环视和反向引用会显示语法错误。含斜杠的字面路径可放进双引号。
- 正文结果显示高亮片段和行号。点选结果可跳到原文，画布和 Base 的命中会打开只读源码，可切回可视化视图。附件参与文件名与路径搜索。
- 首次搜索时在 Worker 中建立本机索引。之后打开同一知识库时会复用索引并处理有变化的文件。回到知识库可搜到已经保存在本机的草稿。若文件提供方保留了外部改动前的时间戳和大小，可用顶部刷新重新检查正文。

把查询写入 Markdown 的 `query` 代码块，预览即可显示结果。多个查询块与资料库搜索共用索引，点击结果可打开对应原文。

````markdown
```query
tag:#项目 [状态:进行中] task-todo:复核
```
````

## AI 问答与摘要

- **问知识库**。在知识库首页输入问题，点 **查找来源**。应用先完成本机索引，再显示相关 Markdown 片段和行号。默认选中展开的第一条，可逐条核对并调整勾选。点 **生成回答** 后，可从来源按钮打开原笔记并定位命中处，再点 **返回 AI 结果** 继续查看或保存回答。
- **总结笔记**。在 Markdown 笔记的底部点 **AI 摘要**。编辑时可先选中文字。发送前可检查将使用的内容。长笔记会显示本次使用的开头，可以回到编辑器选中其他段落再总结。
- **保存结果**。点 **另存为笔记**，将原问题、回答或摘要和来源链接写入一份新的 Markdown。生成的结果带有标记，问答检索来源时会跳过已有的 AI 结果。
- **AI 分类整理**。可按笔记或批量生成标签和移动目录的建议。先核对将提交的文字和使用的服务，再生成建议。接受后才修改 YAML 或移动笔记。也可以允许应用在前台空闲时按间隔生成待审阅建议。

在工作台点 **设置 AI 服务**，填写 OpenAI 兼容服务地址和服务要求的 API Key。对话模型用于知识库问答和摘要，转写模型用于 `audio/transcriptions`，可以单独配置其中一种。通常使用 `https://服务地址/v1`。本设备回环地址可用 HTTP 接入无需密钥的本地模型。手机用 iOS 钥匙串或 Android Keystore 保护保存的密钥。选择生成后，配置的服务会收到待发送区的笔记片段，以及问答时输入的问题。

## 知识图谱

- 从知识库顶部打开全局图谱，或从文件顶部打开局部图谱。局部图谱可查看相距一至四层的出链和反向引用。
- 用单指平移、双指缩放，或使用缩放按钮。点选节点后可以打开其原文件，也能切换到节点列表，按标题或路径搜索。
- 筛选中可以显示附件、未解析链接和全局图谱的孤立文件。Markdown 双链、别名、库内 Markdown 链接和画布卡片引用共用反向链接索引。

## 画布与 Base

- 在「新建」里选择画布或 Base，也可直接打开原目录中的 `.canvas` 和 `.base`。在画布上用单指平移、双指缩放，拖动卡片手柄改变位置或尺寸。可编辑文本、文件、网页和分组卡片，添加连线并撤销或重做。
- Base 可切换表格、卡片、列表、看板和地图，读取笔记属性，执行筛选、排序、公式、分组和汇总。可在看板中移动卡片、按列新建笔记。地图从笔记属性或公式读取经纬度。
- 写下 `![[项目.base#跟踪]]` 可在 Markdown 中预览命名视图，也可以直接在 `base` 代码块内写入 YAML。遇到未知布局类型，可以为当前知识库关联一个本机布局，原 YAML 保持原样。画布中的文件卡片和文本卡片双链可在笔记的反向链接中找到。
- 独立 Base 可以搜索当前视图，并把匹配结果导出到原文件所在目录。

## LaTeX 与读书高亮

- Markdown 可切换 **格式编辑**、源码或预览。格式编辑支持加粗、斜体、行内代码、标题、列表、引用和撤销重做。含有表格、公式等需要保留原语法的笔记可继续使用源码编辑。
- 可以新建或打开 `.tex`，按需要切换源码、实时预览和分栏。Markdown 预览也会显示行内与独立的数学公式。
- 在 PDF 的 **本页文字** 或 EPUB 正文中选中文字，点 **保存高亮**。从 **已保存的高亮** 打开对应页或章节，也可以移除高亮。高亮保存在当前手机。
- 在扫描 PDF 中打开 **本页文字 → 识别扫描页**，可阅读、摘录或高亮识别结果。扫描页由 iOS Vision 或 Android 随应用安装的文字识别模型在本机处理。 [Apple Vision](https://developer.apple.com/documentation/vision/vnrecognizetextrequest) · [Google ML Kit 文字识别](https://developers.google.com/ml-kit/vision/text-recognition/v2/android)

## 同步到桌面

1. 在桌面端打开文件夹知识库，然后在「设置 → 同步」创建或连接一个独立的共享目录。
2. 在手机打开自己的本地知识库，点击顶部「知识库同步」，选取同一个交换目录在设备上的副本。也可以先在手机创建交换目录，再让桌面加入。
3. 加密目录使用同一个同步口令。连接后可点击「立即同步」，也可启用知识库界面在前台时的自动同步。

外部同步工具负责在设备间传输交换目录。同步接收的笔记、画布、Base 和附件会写回各端自己的知识库目录。有共同基线的 Markdown 非重叠改动会自动合并，其余并发冲突会保留副本。同步删除的文件进入本地回收目录。Android 使用系统内部共享存储，例如 `Documents` 下的自建目录。iOS 在「文件」中授权两个独立目录。第三方文件提供方仍需分别验证。

也可以在「知识库同步」切换到「网络同步」，填写与桌面端相同的 HTTPS 地址、访问令牌和同步口令。网络同步直接使用当前知识库目录。 [部署与连接](../../docs/01-USER_GUIDE.md#157-使用网络同步)

连接加密目录或网络同步时，可选择「在此设备保存同步凭据」。应用用 iOS 钥匙串或 Android Keystore 保护凭据，重新打开知识库后可以继续连接。可在同步面板移除已保存的凭据。暂停的连接在重启后保持暂停，可以手动恢复。

## 从源码运行

在仓库根目录使用 Node.js 22、仓库指定的 pnpm 和已配置的原生工具链。

```sh
pnpm install --frozen-lockfile
pnpm build:libs
pnpm --filter @code-reader/mobile typecheck
pnpm --filter @code-reader/mobile test
```

iOS 使用 Xcode 26 和 Swift Package Manager，应用最低目标为 iOS 15。

```sh
pnpm --filter @code-reader/mobile sync:ios
open packages/mobile/ios/App/App.xcodeproj
```

在 Xcode 选择模拟器，构建并运行 `App`。安装到实体设备时选择自己的开发签名。

`sync:ios` 会构建移动 Safari 扩展资源，Xcode 将扩展随 iOS 应用一起打包。为真机签名时，在 Apple Developer 中给 `App`、`ShareExtension` 和 `SafariWebExtension` 的 App ID 分配 `group.com.codereader.mobile`，并为三个目标使用包含同一 App Group 的签名配置。 [Apple App Groups](https://developer.apple.com/documentation/xcode/configuring-app-groups)

在 macOS 上可运行 `bash packages/mobile/ios/tests/run-share-inbox.sh` 验证普通分享，运行 `bash packages/mobile/ios/tests/run-safari-clip-inbox.sh` 验证网页剪藏的原文保留与并发重试，或运行 `bash packages/mobile/ios/tests/run-sync-publication-races.sh` 验证同步写入与外部编辑竞争时的原件保护。

Android 需要 JDK 21、Android SDK 36 和 `ANDROID_HOME`，应用最低目标为 Android 7（API 24）。

```sh
pnpm --filter @code-reader/mobile sync:android
cd packages/mobile/android
./gradlew :app:assembleDebug :app:testDebugUnitTest
```

APK 位于 `app/build/outputs/apk/debug/app-debug.apk`。可通过 Android Studio 启动模拟器，或用 `adb install -r` 安装到测试设备。设备连接后，`./gradlew :app:connectedDebugAndroidTest` 可验证原生桥接注册。

## 商店发行

GitHub Actions 的 **Mobile release** 需要手动选择平台和版本号，使用 `mobile-release` 环境中的签名凭据。默认产出签名后的 IPA 或 AAB。勾选上传后，iOS 会把构建交给 App Store Connect，Android 会创建 Google Play 内测草稿。最终分发在对应商店管理后台完成。 [发行工作流](../../.github/workflows/mobile-release.yml) · [App Store Connect](https://developer.apple.com/help/app-store-connect/manage-builds/upload-builds) · [Google Play 发布](https://developers.google.com/android-publisher/edits)

iOS 环境使用对应开发团队的 `IOS_DEVELOPMENT_TEAM`、`IOS_DISTRIBUTION_P12_B64`、`IOS_DISTRIBUTION_P12_PASSWORD`、`APP_STORE_CONNECT_KEY_ID`、`APP_STORE_CONNECT_ISSUER_ID` 和 `APP_STORE_CONNECT_P8`。应用与两个扩展的标识和 App Group 需要在 Apple Developer 登记。

Android 环境使用 `ANDROID_UPLOAD_KEYSTORE_B64`、`ANDROID_UPLOAD_STORE_PASSWORD`、`ANDROID_UPLOAD_KEY_ALIAS` 和 `ANDROID_UPLOAD_KEY_PASSWORD`。上传时还需要 `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON`，并在已建好的 `com.codereader.mobile` Play Console 项目中授予相应发行权限。
