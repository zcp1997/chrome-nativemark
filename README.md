# Bookmark Native

Chrome 桌面端原生书签增强新标签页扩展——以 Chrome 原生书签作为唯一事实来源，打造克制、高审美、零维护的本地导航页。

当前版本：**0.2.0**（变更见 [CHANGELOG.md](./CHANGELOG.md)）

## 文档与原型

- 开发方案（v1.3）：[docs/DEV_SPEC.md](./docs/DEV_SPEC.md)
- v0.2.0 详细开发计划与审核记录：[docs/DEV_PLAN_v1.3.md](./docs/DEV_PLAN_v1.3.md)
- 架构决策记录：[docs/decisions.md](./docs/decisions.md)
- 性能基准：[docs/perf/](./docs/perf/)
- 桌面端交互原型：[docs/prototype.html](./docs/prototype.html)（可直接用 Chrome 打开预览）

## 核心原则

- **Native First（分组视图）**：直接读取 Chrome 原生书签，保留 Chrome 原生目录结构与各组内顺序，首页采用「顶层直接收藏置顶 + 文件夹分段」的分组视图，不建第二套书签库。
- **Local First & 严格只读**：纯本地运行、无后台常驻 Service Worker、零扩展主动外部网络请求（排除用户主动点击打开的目标网站）。Chrome 的 `bookmarks` 权限会提示可读取和修改书签；本扩展当前版本仅使用读取与变更监听能力，不创建、修改、移动或删除任何书签。
- **Desktop Chrome ≥ 134**：专注桌面端宽松认图效率（70px 卡片 / 46px 列表，宽屏 4–6 列）、本地智能拼音/缩写/端口/容错/目录搜索与无闪屏深浅主题。
- **安全导航白名单**：除 HTTP/HTTPS 外，只放行七个内部页的根地址：`chrome://extensions/`、`chrome://flags/`、`chrome://inspect/`（含 7 个官方片段，包括 `#remote-debugging`）、`chrome://bookmarks/`、`chrome://history/`、`chrome://downloads/`、`chrome://settings/`；子路径、查询参数和其他 `chrome://` 页面一律禁用（仍可复制地址）。

## v0.2.0 主要功能

- **新标签页首页**：「外观与偏好」菜单中可选「上次浏览的目录 / 书签栏 / 固定目录」；当前目录标题旁可一键「设为首页」。
- **目录搜索**：搜索结果顶部单独列出匹配的目录，回车直接切换过去。
- **在书签管理器中打开**：当前目录标题和一级分组标题提供入口，定位到对应目录。
- **拼音按需加载**：空闲新标签页不再加载拼音库，悬停搜索入口、按 `/` 或打开搜索时才加载。

## 本地开发与验证

要求：Node.js ≥ 22.13.0、`pnpm`（参见 `package.json` `packageManager`）。

```bash
pnpm install
pnpm dev          # 开发模式（保留 Vite HMR）
pnpm build        # 生产构建（输出至 .output/chrome-mv3）
pnpm verify       # 全量验证：typecheck + lint + AST 只读门禁 + 单测 + 生产构建 + Manifest/CSP/包体 + 真实扩展 E2E
pnpm bench        # 真实扩展性能基准（real100 / mixed1k 各 30 次，报告写入 tests/perf/out/；对旧版构建加 --no-index-assert）
```

指定用于 E2E 验证的 Chrome for Testing / Chromium 可执行文件路径（例如分别验收 Chrome 134 与当前稳定版）：

```bash
CHROME_EXECUTABLE_PATH="/path/to/Google Chrome for Testing" pnpm test:e2e
```

检查脚本与 E2E 都支持 `--dir <构建目录>`，用于对已构建好的同一份产物做验证（发布流程使用）：

```bash
node scripts/assert-manifest.mjs --dir .output/chrome-mv3
node scripts/check-bundle.mjs --dir .output/chrome-mv3
node tests/e2e/m1-extension.mjs --dir .output/chrome-mv3
pnpm package:release   # 打包 ZIP + SHA256 + 从 CHANGELOG 提取发布说明（不重新构建）
```

## 发布

推送 `v*` tag（必须与 `package.json` 版本一致）后，`.github/workflows/release.yml` 会：只构建一次 → 对该产物跑完整校验与 E2E → 打包并逐文件比对 → 创建 GitHub Release（附 ZIP 与 SHA256）。

## 安装与回滚（自用）

校验 SHA256 后把 ZIP 解压到固定目录，在 `chrome://extensions` 打开开发者模式并「加载已解压的扩展程序」。升级前保留上一版目录；出现问题时替换回旧目录并重新加载即可回滚。
