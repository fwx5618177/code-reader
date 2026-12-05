# 知识库同步中继

中继以文件保存客户端上传的交换对象。客户端负责协议解析与内容加解密。

使用 Node.js 22 或更新版本运行。将 `CODE_READER_RELAY_TOKEN` 配置为高熵的随机令牌，长度至少 32 字符，并通过部署环境的密钥配置传入。

```sh
CODE_READER_RELAY_ROOT=/path/to/private-relay-storage node packages/sync-relay/server.mjs
```

服务默认监听 `127.0.0.1:8787`。可通过 `CODE_READER_RELAY_HOST` 和 `CODE_READER_RELAY_PORT` 指定监听地址。部署时由 HTTPS 反向代理转发请求，并保留 `Authorization` 与 `X-Code-Reader-Expected` 请求头。应用中填写 HTTPS 服务地址，由客户端追加 `/v1`。

单库模式为每个知识库配置独立实例、访问令牌和存储目录。将目录放在支持本地原子重命名和硬链接的文件系统上，并限制该目录仅由中继服务账户访问。备份时保留已发布的 `sync.json`、`devices` 和 `blobs`。

中继以独占方式创建 `sync.json` 和每个同步变更批次。后续请求无法替换已发布的这些对象。

默认允许 64 个并行暂存会话，暂存字节总量上限为 32 GiB，闲置 30 分钟的会话会被清理。Node 集成可用 `createSyncRelay({ root, token, maxUploads, maxStagedBytes, uploadTtlMs, maxRequests })` 调整上限，随后自行调用 `server.listen()`。

## 账号同步服务

要让多个账号或知识库共用一个服务，使用 `hub.mjs` 和一个独立的数据目录。通过部署环境传入 `CODE_READER_HUB_SIGNUP_TOKEN` 以开启邀请注册。清空该变量并重启可关闭注册，现有账号仍可登录。

```sh
CODE_READER_HUB_ROOT=/path/to/private-hub-storage node packages/sync-relay/hub.mjs
```

服务默认监听 `127.0.0.1:8788`。可用 `CODE_READER_HUB_HOST` 和 `CODE_READER_HUB_PORT` 配置监听地址。通过同一个 HTTPS 地址转发 `/hub/v1/` 和 `/vaults/`，保留 `Authorization` 和 `X-Code-Reader-Expected` 请求头。

在桌面或手机的 **网络同步 → 账号同步** 输入该 HTTPS 地址。登录后创建或选择远程知识库，并为本机领取令牌。同一账号的其他设备可以选择同一远程知识库，使用相同的同步口令解密内容。账号密码用于登录，知识库同步口令留在设备上。单台设备授权可在账号面板中撤销。

同一服务上的不同账号也可以共享知识库。库主邀请已注册的账号，受邀人在应用里接受后可为自己的设备授权。同步口令通过另行约定的途径交给协作者。库主可单独撤销共享库中的设备，成员只能管理自己的设备。移除或退出共享会立即撤销该成员的全部设备授权。

一个远程库最多可有 20 名协作者，包含待接受的邀请。每个账号可收到或加入最多 32 个共享库。一个远程库最多可授权 128 台设备，每个账号在同一库最多可授权 16 台。服务会在下一次修改账号记录时提交账本升级，原有账号、知识库和设备令牌可继续使用。

个人偏好档案也保存在账号数据中。服务保存密文、版本号和更新时间，并按账号隔离权限。编码后的密文上限为 48 KiB。账号会话可直接读取或更新偏好，也可通过 `POST /hub/v1/preferences/device` 发放有效期为 90 天的设备令牌。设备可用该令牌读取和更新偏好，并通过 `DELETE /hub/v1/preferences/device` 撤销自身令牌。令牌只授权偏好档案。HTTPS 代理需放行 `/hub/v1/preferences` 的 GET 和 POST，以及 `/hub/v1/preferences/device` 的 POST 和 DELETE。

备份时保留账号服务根目录中的账户记录及各知识库已提交的内容。目录只允许中继服务账户访问，每个根目录同时由一个运行中的服务管理。账号服务默认限制每个库已发布的数据为 32 GiB、10 万个对象，暂存默认限制每库 8 GiB、实例共 32 GiB。Node 集成通过 `createSyncHub` 调整上限。关闭服务后可等待 `server.disposed` 完成清理，再重新打开同一目录。

```sh
pnpm --filter @code-reader/sync-relay test
```

## 账号知识库的私有书签

账号中继为每个账号和远程知识库保存独立的加密书签档案。桌面和移动端使用该知识库的设备令牌操作自己的档案，并在本机使用书签口令加解密。备份中继根目录时一并保留 `.hub-bookmarks-*.json`。每个档案的密文上限为 512 KiB。
