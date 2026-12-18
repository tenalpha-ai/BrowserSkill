# TenAlpha fork 说明

这个仓库是 [Tencent/BrowserSkill](https://github.com/Tencent/BrowserSkill) 的 fork，目前只改了浏览器扩展（`apps/extension`）和文案（`packages/i18n`），CLI 和 daemon 与上游一致。改动明细见 `CHANGELOG.zh-CN.md` 的「未发布」部分。

## 和上游的区别

- **品牌**：`wxt.config.ts` 的 Chrome 构建把名称改为「TenAlpha 浏览器连接」，图标换成蓝色（`assets/logo.png`），方便和商店版 BrowserSkill 同时安装。
- **固定扩展 ID**：同一处写入了 manifest `key`，任何机器装出来的 ID 都是 `kbdcaibagpbhgoggpcimiphdafncmcoh`。DSH 工作台的 relay 只放行这个 ID。对应的签名私钥不在仓库里。
- **本机连接默认关闭**：弹窗「本机」页有独立开关。远程连接不受这个开关影响。
- **多个远程同时在线**：弹窗「远程」页可以添加多个服务，每个服务可以单独断开。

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
