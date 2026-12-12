# 独立工作区 RPC v1

独立入口使用仓库锁定的 Theia Node 后端、磁盘文件提供器和 WebSocket RPC。启动者授予一个本地目录的文件读写权限。轻量浏览器界面和 Node 客户端调用同一个版本化服务。默认的 Tauri、Electron 和完整 Browser 工作台继续从各自的入口启动。

## 本机运行

按仓库说明安装 `app` 的依赖，使用 Node.js 24 或更高版本。从仓库根目录运行以下命令。用测试目录替换参数即可打开指定工程，服务默认使用系统分配的回环端口。

```sh
ride_entry=app/applications/browser/standalone-workspace
ride_fixture=$(mktemp -d)
printf 'Workspace v1\n' > "$ride_fixture/readme.txt"
export RIDE_WORKSPACE_TOKEN=$(node -p 'require("node:crypto").randomBytes(32).toString("base64url")')
node "$ride_entry/server.cjs" "$ride_fixture" --port 41960 &
ride_workspace_pid=$!
```

从终端输出取得实际地址。对于上例，在 Chrome 等浏览器打开 `http://127.0.0.1:41960/`。在浏览器的凭据提示中输入用户名 `ride` 和当前工作区令牌，填写相对路径 `readme.txt`，打开文件并保存。刷新页面会重新打开该标签页最近读取的文件。

在同一 shell 中运行独立消费者。`read` 将原始字节写到标准输出，`open` 和 `save` 输出 JSON。`save` 从本地文件读取新字节，使用读回内容的 SHA-256 作为条件。

```sh
ride_origin=http://127.0.0.1:41960/
node "$ride_entry/client.cjs" "$ride_origin" open
node "$ride_entry/client.cjs" "$ride_origin" read readme.txt > "$ride_fixture/before.txt"
ride_revision=$(shasum -a 256 "$ride_fixture/before.txt" | cut -d ' ' -f 1)
printf 'Updated by the Node client\n' > "$ride_fixture/update.txt"
node "$ride_entry/client.cjs" "$ride_origin" save readme.txt \
  --revision "$ride_revision" --input "$ride_fixture/update.txt"
node "$ride_entry/client.cjs" "$ride_origin" read readme.txt | cmp - "$ride_fixture/update.txt"
kill "$ride_workspace_pid"
```

## 传输和授权

- 服务只监听 `127.0.0.1`，校验请求的 Host 和浏览器 Origin。浏览器通过同源 HTTP Basic 登录，协议客户端以 `Authorization: Bearer` 请求 `/`，取得 Theia 的 `HttpOnly`、`SameSite=Strict` 连接 Cookie，随后用于 Socket.IO 握手。后端拒绝缺少有效 Cookie 的握手，未授权的 HTTP 请求也无法领取 Cookie。
- 一个服务进程只授权启动时选定的目录。令牌是本机共享的读写授权。停止服务会撤销连接 Cookie，下一次启动可换发令牌。此入口依赖操作系统对运行用户和工程目录的授权。
- Socket.IO 命名空间为 `/services`，传输路径为 `/socket.io/`。客户端沿用 Theia 的 `initialConnection` 握手、通道复用和 MessagePack RPC。业务通道固定为 `/services/ride-workspace/v1`，使用 [v1 常量](../app/applications/browser/standalone-workspace/protocol.cjs)和[共用连接代码](../app/applications/browser/standalone-workspace/connection.cjs)。

## 方法和错误

| 调用 | 成功响应 | 约束 |
| --- | --- | --- |
| `openWorkspace()` | `{ version: 1, name, maxFileBytes: 1048576 }` | 打开本次启动授予的目录 |
| `readFile(path)` | `{ path, bytes: Uint8Array, revision }` | `path` 以 `/` 分隔，仅允许现有常规文件 |
| `saveFile(path, expectedRevision, bytes)` | `{ path, revision, byteLength }` | 比对当前内容的 SHA-256，在同目录暂存并校验后原子替换，用现有权限写入 |

读取和保存限 1 MiB。路径检查拒绝绝对路径、上级跳转、符号链接和多重硬链接。浏览器文本区使用 UTF-8，保留统一的 CRLF 换行。协议客户端直接读取和保存字节。此版本只开放工作区和文件方法，适合相互信任的本机进程。操作系统层的目录并发改名和文件锁遵循运行账号及文件系统的权限边界。重试一次结果未知的保存前，先读取最新修订号。

HTTP 认证失败返回 `401`，Host 或 Origin 错配返回 `403`。RPC 使用 Theia 应用错误 `-32061`，机器可读原因在 `error.data.code`。

| `error.data.code` | 含义 |
| --- | --- |
| `INVALID_PATH` | 相对路径格式无效 |
| `INVALID_ARGUMENT` | 保存参数缺少有效修订号或字节 |
| `ACCESS_DENIED` | 文件类型、链接、已更换的工作区根或文件权限拒绝操作 |
| `NOT_FOUND` | 授权目录内的文件已不存在 |
| `FILE_TOO_LARGE` | 文件超过字节上限 |
| `REVISION_CONFLICT` | 读写期间检测到变动，需重新读取 |
| `IO_ERROR` | 文件系统操作或暂存校验失败 |

## 独立验证

以下命令启动隔离的 Node 后端和临时目录。指定 macOS 已安装的 Google Chrome 后，测试会在 Chrome 中打开文件、保存一次并刷新，再从独立进程及磁盘核对同一文件的字节。协议测试还验证授权拒绝、路径限制及过期修订号。

```sh
RIDE_WORKSPACE_CHROME='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' \
  node --test app/applications/browser/standalone-workspace/acceptance.test.cjs
```

R-SDK 可在其消费方增加调用上述 Theia v1 通道的适配器。完整工作台接入同一受限授权、跨设备配对和生产部署是后续验收项。

## 主线工作台关窗验收

关窗验收使用标准 Browser 产物和它的 Node 后端。可以在隔离源码副本从 `app` 目录执行 `npm run build:extensions` 和 `npm --workspace applications/browser run build:prod`，或使用与源码相配的现成产物。从本仓根目录执行以下测试，将 `RIDE_WORKBENCH_BACKEND` 指向该产物的 `applications/browser/lib/backend/main.js`。

```sh
RIDE_WORKSPACE_CHROME='/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' \
RIDE_WORKBENCH_BACKEND="$PWD/app/applications/browser/lib/backend/main.js" \
RIDE_WORKBENCH_RECEIPT_DIR="$(mktemp -d)" \
  node --test app/applications/browser/standalone-workspace/workbench-lifecycle.test.cjs
```

测试先通过主线工作台的快速打开入口打开临时工程里的文件，核对 Monaco 显示内容并记录浏览器实际发出的文件读取。浏览器退出并确认进程消失后，测试用独立 Node 子进程和该测试会话的 Cookie 调用原生 `/services/remote-filesystem`，按 `readFile`、`writeFile`、`readFile` 的顺序执行。测试对照磁盘字节，并再次打开主线工作台验证新内容。回执目录的 `workbench-lifecycle.json` 保存运行命令、PID、时间顺序、文件摘要和产物摘要。

该回执覆盖同一主线 Node 后端跨工作台生命周期的复用。主线 Browser 的原生文件 RPC 使用产品已有的本机授权，目录级授权由前文的 v1 入口提供。
