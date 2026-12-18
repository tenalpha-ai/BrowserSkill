# TenAlpha fork 说明

这个仓库是 [Tencent/BrowserSkill](https://github.com/Tencent/BrowserSkill) 的 fork，目前只改了浏览器扩展（`apps/extension`）和文案（`packages/i18n`），CLI 和 daemon 与上游一致。改动明细见 `CHANGELOG.zh-CN.md` 的「未发布」部分。

## 和上游的区别

- **品牌**：`wxt.config.ts` 的 Chrome 构建把名称改为「TenAlpha 浏览器连接」，图标换成蓝色（`assets/logo.png`），方便和商店版 BrowserSkill 同时安装。
- **固定扩展 ID**：同一处写入了 manifest `key`，任何机器装出来的 ID 都是 `kbdcaibagpbhgoggpcimiphdafncmcoh`。DSH 工作台的 relay 只放行这个 ID。对应的签名私钥不在仓库里。
- **本机连接默认关闭**：弹窗「本机」页有独立开关。远程连接不受这个开关影响。
- **多个远程同时在线**：弹窗「远程」页可以添加多个服务，每个服务可以单独断开。

## 让你的服务连上用户的浏览器

Agent 跑在服务器上，扩展跑在用户电脑上。扩展主动连向服务器，所以用户电脑不需要开放端口。双方第一次建立信任靠一条**配对链接**：

```text
wss://你的域名/extension#<一次性密钥>
```

服务器生成这条链接，交给用户。用户在扩展弹窗的「远程」页粘贴并保存后，扩展会做两件事：

1. 用 `#` 后面的一次性密钥调用 `POST https://你的域名/extension/authorize`，换回一个只属于这台浏览器的设备令牌。一次性密钥用完即作废，默认 5 分钟过期。
2. 用设备令牌打开 `wss://你的域名/extension`，之后一直保持连接。断线会自动重连；设备令牌默认 30 天后自动轮换，90 天没续期会失效，需要重新配对。

服务器上的 Agent 用 `bsk` CLI 操作这台浏览器，和操作本机浏览器的命令一样。

### 最小接入：一台服务器、一个用户

适合自己用或先跑通。下面的命令都在服务器上运行，并使用同一个 `BSK_HOME`。

**1. 以 server 模式启动 daemon。** 推荐放在 TLS 反向代理后面，daemon 只监听本机：

```sh
bsk daemon start --mode server --listen 127.0.0.1 --port 52800 \
  --public-url wss://browser.example.com/extension
```

反向代理需要把 `/extension` 和 `/extension/authorize` 都转发到 `127.0.0.1:52800`，并保留 WebSocket 升级头和 `Origin`、`Authorization`、`Sec-WebSocket-Protocol` 三个请求头。WebSocket 是长连接，代理的读超时要调长（DSH 用 3600 秒）。没有反向代理时，可以用 `--tls-cert` / `--tls-key` 让 daemon 自己终止 TLS。公网地址必须是 `wss://`，`ws://` 只允许本机调试。

**2. 生成配对链接：**

```sh
BSK_AUTO_START=0 bsk daemon pair
```

输出就是完整的配对链接。它等同于临时密码：只发给要配对的那个人，不要写进日志或工单。

**3. 用户在扩展里粘贴。** 打开「TenAlpha 浏览器连接」弹窗 →「远程」→ 粘贴 → 保存。看到这个服务显示「已连接」就完成了。已经连着其他服务（例如 DSH）也不受影响，扩展会新增一条连接。

**4. 确认连上并试用：**

```sh
BSK_AUTO_START=0 bsk status --json            # 能看到这台浏览器的 instance_id
BSK_AUTO_START=0 bsk session start --browser <instance_id> --no-focus --json
BSK_AUTO_START=0 bsk navigate https://example.com --session <session_id>
BSK_AUTO_START=0 bsk session stop <session_id>
```

**5. 管理设备：** `bsk daemon devices` 列出已配对设备，`bsk daemon revoke <DEVICE_ID>` 吊销一台。吊销后约 1 秒内断开连接。

`BSK_HOME` 里存着设备授权，要持久化；同一个目录同一时间只能有一个 daemon 使用，容器滚动发布时新实例会等旧实例退出。完整参数见 [docs/remote-extension-connection.md](docs/remote-extension-connection.md)。

### 多用户：每个人只能用自己的浏览器

一台 daemon 可以同时连很多人的浏览器，但 `bsk` 自己不知道哪台浏览器属于哪个用户。多用户服务要自己记住这层对应关系，并保证 Agent 替 A 干活时只能用 A 的浏览器。DSH 的做法可以照搬（代码在 agent-builder 的 `plugins/user-browser/runtime/`）：

1. **登记链接属于谁。** 用户在你的页面上点「生成连接链接」时，服务端调用 `bsk daemon pair`，把链接里 `#` 后的密钥做 sha256，和当前用户、过期时间一起存库，再把链接返回给这个用户（`app-server.mjs` 的 `POST /api/pairing-links`）。
2. **在 daemon 前面加一层转发。** 公网只暴露这一层，由它转发 `/extension/authorize` 和 WebSocket 到本机 daemon（`relay.mjs`）。当一次 `action: "pair"` 的请求返回 200 时：
   - 用请求头 `Authorization: Bearer <密钥>` 的 sha256 查出这条链接是发给谁的，并原子地把链接标记为已用；
   - 用返回的 `device_id` 在 `bsk daemon devices --json` 里查到这台浏览器的 `browser_id`，记成「用户 → 设备」；
   - 查不到主人的配对立即 `bsk daemon revoke`；一个人只保留一台设备时，同时吊销他的旧设备。
3. **执行时注入浏览器。** Agent 不能自己选浏览器。你的执行层根据当前用户查出 `browser_id`，自己加上 `--browser <browser_id>`，并拒绝 Agent 传入的 `--browser`、`--session`、`--scope`（DSH 的白名单在 `argv.mjs`）。
4. **只放行这个扩展。** 转发层检查 `Origin` 必须是 `chrome-extension://kbdcaibagpbhgoggpcimiphdafncmcoh`，其他一律 403。如果以后改用商店分配的新 ID，这里也要同步放行。

验收时可以用两条 curl 检查转发层：非本扩展的 `Origin` 应返回 403，本扩展 `Origin` 但不带凭据应返回 401。

### 不想跑 bsk daemon 的情况

如果你的服务已经有自己的账号体系，也可以不用 `bsk daemon`，直接实现扩展认的网关协议：配对换令牌、令牌轮换、`Sec-WebSocket-Protocol: bsk-auth.<令牌>` 认证和原生 RPC 帧。协议见 [docs/remote-extension-connection.md 的 Third-party gateway protocol](docs/remote-extension-connection.md#third-party-gateway-protocol)。工作量明显更大，建议先用上面的 daemon 方案。

## 私有分发（当前用法）

员工从 DSH 工作台「我的浏览器」页下载 zip 并加载已解压的扩展。包放在 `https://downloads.tenalpha.ai/browserskill/<版本>/`，最新版本见 `browserskill/latest.json`。

发一个新版本：

1. 修改 `apps/extension/package.json` 的 `version`，在根目录运行 `pnpm ext:build:zip`，产物在 `apps/extension/dist/`。
2. 上传 zip 和 `latest.json`。
3. 修改 agent-builder 的 `plugins/user-browser/runtime/extension-release.mjs`，让工作台页面指向新版本。

## 上架商店前要改的地方

- **去掉 `key`。** Chrome 应用商店不接受带 `key` 的包，上架后会分配新的扩展 ID。建议把 `key` 改成只在私有构建参数下注入，让默认构建可以直接上架。
- **名称、图标和本机默认开关**：按上架品牌决定，相关代码集中在 `wxt.config.ts`、`assets/logo.png` 和 `src/lib/instance-id.ts`。
- **工作台放行新 ID。** agent-builder 的 `plugins/user-browser/runtime/extension-release.mjs` 中 `EXTENSION_ORIGIN` 目前是单个值（relay 用它校验 Origin），商店版要连工作台，需要把它改成允许列表。
- 上游的 `.github/workflows/release-extension.yml` 已经包含 Chrome、Edge、Firefox 商店的发布 job，需要配置 secrets 和 `EDGE_ADDONS_PRODUCT_ID` 等变量。

## CI 现状

- 这个 fork 的 GitHub Actions 还**没有启用**，PR 不会触发检查。启用前请先确认费用：上游 CI 包含 `windows-latest` 任务，发版 workflow 还会运行 macOS 和 Windows 构建。
- CI 中的 changelog 检查要求同一个 PR 同时更新 `CHANGELOG.md` 和 `CHANGELOG.zh-CN.md`。
- 本地检查（在 `apps/extension` 下运行）：`npx tsc --noEmit`、`npx biome check src`、`npx vitest run`。`remote-connection.browser.test.ts` 需要设置 `BSK_TEST_CHROME`，还需要 `target/debug/bsk`，否则会跳过。
