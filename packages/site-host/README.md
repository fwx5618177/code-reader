# Code Reader 网站托管服务

这是 Code Reader 静态网站的自托管服务。需要 Node.js 22 或更新版本，无需安装依赖。桌面端用发布令牌上传站点的完整版本。站点可以公开访问，也可以为不同读者设置独立的访问密码。

## 本地启动

```sh
export CODE_READER_SITE_HOST_DIR=/path/to/private/site-host-data
export CODE_READER_SITE_HOST_TOKEN="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("base64url"))')"
node packages/site-host/server.mjs
```

默认监听 `127.0.0.1:8790`，可通过 `HOST` 和 `PORT` 修改。令牌只接受 32 到 256 个 ASCII 字符 `A-Z`、`a-z`、`0-9`、`_`、`-`。每个实例使用一个令牌管理该实例的所有站点。

公网部署使用独立的 HTTPS 域名，通过反向代理把整个域名转发到此服务。保留上传请求的 `Authorization` 和 `Content-Length`，将代理上传限制和超时设为可覆盖网站所需附件。网站数据目录仅由服务账户访问。每个目录只运行一个实例，并使用支持原子重命名的本地文件系统。备份整个数据目录可以保留已发布的网站。

在 Code Reader 中填写此 HTTPS 来源、站点名和令牌。公开入口为 `https://<域名>/sites/<站点名>/`。站点名支持 1 至 63 个小写英文字母、数字和连字符，首尾必须是字母或数字。

## 发布接口

写请求使用 `Authorization: Bearer <令牌>`。服务不添加跨域访问许可。`<site>` 表示站点名，`<id>` 表示创建发布版本时返回的 `releaseId`。

| 请求 | 请求体 | 成功 |
| --- | --- | --- |
| `GET /api/v1/capabilities` | 无 | `200`，返回 `{"passwordProtectedSites":1}` |
| `POST /api/v1/sites/<site>/releases` | JSON `{"files":[{"path":"index.html","size":123}]}`，实际清单须含 `index.html` 和 `styles.css` | `201`，返回 `{"releaseId":"…"}` |
| `PUT /api/v1/sites/<site>/releases/<id>/files/<path>` | 文件原始字节，`Content-Length` 与清单相同 | `204` |
| `POST /api/v1/sites/<site>/releases/<id>/commit` | 无 | `204` |
| `DELETE /api/v1/sites/<site>/releases/<id>` | 无 | `204`，取消未提交版本 |
| `DELETE /api/v1/sites/<site>` | 无 | `204`，下线站点 |

清单支持 `index.html`、`styles.css`、`pages/<name>.html` 和 `assets/<name>.<ext>`。附件后缀为 `png`、`jpg`、`jpeg`、`gif`、`webp`、`avif`、`bmp`、`mp3`、`wav`、`ogg`、`m4a`、`flac`、`mp4`、`webm`、`ogv`、`pdf`。名称使用 ASCII 字母、数字、下划线和连字符，最长 128 字符。PDF 以附件下载方式返回。

发布前旧版本仍可读取。待上传文件全部写完后，提交会原子替换活动版本。用相同的上一版本启动的两个发布最多有一个可以提交。上传未完成或提交遇到版本冲突时返回 `409`。认证失败返回 `401`。服务重启时保留活动版本并清理遗留暂存文件。活动表所在目录刷新失败时，保留以前版本的字节，等待后续刷新成功后再清理。仅已选中的活动版本由新读请求访问。

公开站点支持 `GET` 和 `HEAD`。附件支持单段字节范围请求。公开响应禁止脚本和内容类型嗅探，使用 `Cache-Control: no-store`。

## 访客密码

首次创建站点时，可以在发布清单中加入 `"initialPassword":{"name":"同事","password":"…"}`。服务回应 `201` 并包含 `"access":"password"`，密码在版本提交时与网站同时生效。已有站点收到 `initialPassword` 时返回 `409`。后续发布保留当前访问设置。

以下接口均使用同一发布令牌，返回 `{"mode":"public"|"password","passwords":[{"id":"…","name":"…"}]}`。响应仅包含密码的名称和 ID。

| 请求 | 作用 |
| --- | --- |
| `GET /api/v1/sites/<site>/access` | 查看当前访问设置 |
| `POST /api/v1/sites/<site>/access/passwords` | JSON `{"name":"同事","password":"…"}`，添加访客密码。添加首个密码会立即启用保护 |
| `DELETE /api/v1/sites/<site>/access/passwords/<id>` | 撤销指定密码，同时使对应会话失效 |
| `DELETE /api/v1/sites/<site>/access` | 明确改为公开访问并清除所有访客密码 |

每个站点最多 12 个访客密码。名称去除首尾空白后须为 1 至 64 字符。密码须为 12 至 128 个 JavaScript 字符单元，首尾空白保留，禁止 ASCII 控制字符，也不能复用发布令牌。重复密码或名称返回 `409`。移除最后一个密码也返回 `409`，需要明确改为公开访问。活动表未确认写入磁盘时，下线和访问策略接口返回 `503`。重试会重新检查活动表的持久化状态。

受保护站点的页面会显示中文密码表单。样式和媒体直链也需要通过同一站点的会话验证。登录 Cookie 仅用于对应站点，包含 `HttpOnly`、`SameSite=Lax` 和 `Secure`，有效期为 12 小时。重新发布或使用原令牌重启服务后，有效会话可继续使用。轮换发布令牌会使所有旧会话失效。

生产环境始终使用 HTTPS。只在直接访问本机时，可用 `HOST=127.0.0.1 CODE_READER_SITE_HOST_INSECURE_LOCAL_HTTP=1` 禁用 `Secure` 做本地 HTTP 验收。该模式拒绝带常见代理转发标头的登录请求。

密码在磁盘上以带随机盐的 scrypt 校验值保存。服务可读取旧版公开活动表和包含访客密码的第二版活动表。未创建托管账号的实例写入第三版结构，旧版服务会拒绝启动，以保留访问设置及协作授权的语义。

## 协作者发布

站点必须先由所有者发布。所有者可以为一个站点生成多个独立令牌，每个令牌只能读取该站点的当前版本或提交自己的发布。协作者更新沿用同一公开网址，并保留访客密码和其他协作授权。下线站点会移除该站点的授权。

所有者使用实例的发布令牌管理协作者。

| 请求 | 成功 | 作用 |
| --- | --- | --- |
| `GET /api/v1/sites/<site>/publishers` | `200` | 返回 `{"publishers":[{"id":"…","name":"…"}]}` |
| `POST /api/v1/sites/<site>/publishers` | `201` | 接收 `{"name":"…"}`，返回 `{"publisher":{"id":"…","name":"…"},"token":"crpub_…"}` |
| `DELETE /api/v1/sites/<site>/publishers/<id>` | `200` | 撤销令牌，结束该协作者尚未提交的上传，返回更新后的列表 |

每个站点最多 32 个协作者。名称去除首尾空白后须为 1 至 64 字符，禁止 ASCII 控制字符，同站点名称不能重复。令牌只在创建回执中显示一次，服务仅保存其 SHA-256 摘要。重复撤销同一授权会返回当前列表。活动表未确认写入磁盘时，撤销返回 `503`，重试会重新检查持久化状态。

所有者和协作者都可以通过 `GET /api/v1/sites/<site>/revision` 查看待核对的版本。响应包含 `role`、`revisionId`、`routeMode` 和当前版本的 `pages/*.html` 路径列表。所有者查询尚未发布的站点时，`revisionId` 为 `null`、`pages` 为空，服务建议使用 `routeMode: "portable"`。

创建发布时可以在清单中提供 `routeMode: "portable"` 或 `"legacy"`。可移植模式以知识库相对路径生成公开页面路径，便于在不同设备更新同一站点。站点第一次提交时确定模式，之后显式提交另一模式会返回 `409`。省略此字段时沿用已发布站点的模式，旧客户端首次发布时使用 `legacy`。未记录模式的历史站点按 `legacy` 读取。

协作者使用 `Authorization: Bearer crpub_…` 调用版本查询、创建发布、上传、提交和取消接口。创建发布时必须在清单中传入已查看的 `expectedRevisionId`。所有者也可传入该字段，`null` 表示仅在站点尚未发布时创建。版本自核对后变更时返回 `409`，并要求重新核对。协作者不能设置访客密码、管理授权、下线站点或操作另一个发布者的暂存版本。

## 托管账号

实例管理员可以在桌面端的「自建站点管理」中用实例令牌读取账号、创建账号、签发新令牌或停用旧令牌。新令牌只在本次回执中显示，服务保存 SHA-256 摘要。账号持有人在同一托管服务器填写自己的发布令牌，然后连接账号、选择已有站点或填写新站点标识。用账号首次成功发布时，服务登记该站点归属。站点下线后，地址仍保留给该账号。实例管理员继续管理实例内的所有站点。

账号持有人可以发布、下线、管理访问密码及协作者。发布时需要核对站点版本，新站点使用 `expectedRevisionId: null`。签发新令牌或停用令牌会使旧令牌失效并取消账号未提交的版本，已上线的网站可继续访问。服务最多接受 64 个账号及 64 个账号站点标识。账号和持久站点归属在首次创建账号后保存在第四版活动表，备份数据目录时应一并保留。

| 请求 | 授权 | 成功 |
| --- | --- | --- |
| `GET /api/v1/hosting/accounts` | 实例管理员 | `200`，返回账号 ID、名称和启用状态 |
| `POST /api/v1/hosting/accounts` | 实例管理员 | 传入 `{"name":"编辑部"}`，返回 `201`、账号和一次性显示的令牌 |
| `POST /api/v1/hosting/accounts/<id>/token` | 实例管理员 | `200`，返回账号和新令牌 |
| `DELETE /api/v1/hosting/accounts/<id>/token` | 实例管理员 | `200`，返回停用后的账号 |
| `GET /api/v1/hosting/sites` | 账号 | `200`，返回账号及其站点标识 |

## 资源限制

- 清单最多 1 MiB，包含至多 4,096 个文件。
- 单文件最多 256 MiB，单版本最多 1 GiB。按清单为上传和活动文件保留空间，合计最多 8 GiB。文件系统的元数据开销需另留空间。
- 最多 64 个活动站点、32 个暂存版本、16 个并行上传和 64 个并行读取。活动表刷新失败或仍有读请求时，退役版本暂时计入存储限额。
- 暂存版本在没有上传活动满 30 分钟后清理。上传请求最长 5 分钟，连接空闲 60 秒后关闭。
- 密码表单最多 4 KiB，同时执行最多 3 个访客验证。每分钟接受最多 60 次失败尝试，同一站点及 TCP 对端最多 12 次。反向代理后共用 TCP 对端的访客共享该对端额度。

```sh
node --test packages/site-host/server.test.mjs
```
