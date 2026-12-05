# 端到端回归测试

在构建好的应用上执行真实操作：启动 Electron（临时用户数据目录、远程调试端口 9333），写入种子数据，经 Chrome DevTools Protocol 模拟键盘、输入法提交与点击，再读数据库或页面核对结果。不依赖第三方测试框架（Node 22+ 自带 WebSocket）。

```bash
pnpm e2e                 # 先构建再运行全部场景
node e2e/run.mjs 标签     # 已构建时只跑名称含“标签”的场景
node e2e/vault.mjs        # 已构建时运行文件夹知识库场景
node e2e/browser-clipper.mjs # 验证剪藏接收与原目录保存
node e2e/vault-sync.mjs   # 已构建时运行双实例的原目录同步场景
node e2e/vault-relay.mjs  # 已构建时运行双实例的加密网络同步场景
```

失败的场景会在 `test-results/e2e/` 留下截图，进程以非零状态退出。

| 文件 | 内容 |
|------|------|
| `cdp.mjs` | 启动与连接、CDP 会话、页面操作（`eval` / `call` / `press` / `type` / `click` / `mouseClick` / `sql` / `rows`） |
| `run.mjs` | 种子数据与场景 |
| `vault.mjs` | 用真实目录验证编辑保存、并发副本、外部移动、版本恢复、原目录媒体、PDF/EPUB 阅读与检索、摘录回写、组合查询与笔记内查询块 |
| `vault-canvas.mjs` | 验证画布原目录读写、卡片与连线编辑、撤销重做、文件引用、外部修改与新建 |
| `vault-bases.mjs` | 验证原目录 Base 查询、分组和公式、笔记内嵌、YAML 属性回写、外部改动和新建 |
| `daily-notes.mjs` | 验证日历与命令面板、日记模板、按年月创建目录及更改规则后复用已有日记 |
| `obsidian-daily-notes.mjs` | 打开真实 Obsidian 目录，读取原日记配置、撤销预览、复用旧日记并按原模板新建 |
| `obsidian-daily-import.mjs` | 在临时 Electron 中复制原目录，验证确认设置后能定位已复制的模板、打开因重名改名的日记 |
| `browser-clipper.mjs` | 验证真实 Electron 的本机接收、授权、收件箱和库内落盘。构建浏览器扩展后加 `--chrome` 可在新建的 Chrome 测试配置中通过真实扩展发送选区 |
| `vault-sync.mjs` | 用两个独立应用进程验证加密同步、附件补传、离线冲突、删除、同名占用和多原目录身份 |
| `vault-relay.mjs` | 用两个独立应用进程和本机中继验证网络传输、密文、冲突、删除回收、中继重启和加密身份核对 |

编写场景时注意：

- 编辑器里有光标时 `⌘1` / `⌘2` 会被编辑器拦截，切换模式请点顶部按钮。
- 逐字输入（`type(text, { perChar: true })`）才会触发输入规则与补全；自动保存约 2.8 秒后写入数据库。
- CodeMirror 的补全列表刚出现的 75ms 内会忽略回车（防止误接受），按回车前稍等。
- 预加载脚本暴露的 `window.electron` 是冻结对象，不能打补丁拦截调用。
- 启动参数关闭了 Chromium 对被遮挡、后台窗口的节流：否则窗口不在最前时不出帧，`ResizeObserver` 不触发，虚拟列表只渲染几行（截图会强制出帧，看起来却正常）。
- 写作侧栏的虚拟文件树也是 `role=listitem`，且在 DOM 中更靠前；找知识库条目请用 `[role=listitem] [data-selected]`。
- 只移动光标不会弹出补全；需要补全时逐字输入或按 Ctrl+空格 / Option+`（`press('Dead', { code: 'Backquote', modifiers: ALT })`）。
- 需要 Node 22+（全局 `WebSocket`）；仓库的 `.nvmrc` 与 GitHub 工作流都使用 Node 22。
