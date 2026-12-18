# Bookmark Native

把 Chrome 原生书签做成新标签页：打开就能看到书签，按 `/` 敲拼音、首字母或域名就能搜。不另建书签库，不联网，也不改你的书签。

**[从 Chrome 应用商店安装](https://chromewebstore.google.com/detail/bookmark-native/gonchlbfbehkkfbghbdiooljmdenjfle)**

![浅色主页](./store/images/screenshot-1-home-light.png)

| 深色主题 | 全拼与首字母混输 |
|---|---|
| ![深色主页](./store/images/screenshot-2-home-dark.png) | ![混输搜索](./store/images/screenshot-4-search-mixed-dark.png) |

## 为什么做

书签一多，在 Chrome 里就不顺手：书签栏摆不下，文件夹要层层点开；自带搜索只认原文，找「小红书」得先切中文输入法。

常见的新标签页扩展大多另建一套书签库，要导入、要账号同步，或者塞满壁纸和资讯。我只想要一件事：打开新标签页就是自己的书签，敲几个字母就能找到。书签照旧在 Chrome 里整理和同步，扩展只管显示和查找。

## 装上之后

- **打开就是你的书签**。书签栏链接置顶，各文件夹按 Chrome 原顺序分组排开；在 Chrome 里增删改书签，页面马上跟着变。
- **搜索不用切输入法**。`xhs`、`xiaohongshu`、`xiaohs` 都能找到「小红书」；支持中文、域名和端口、`b站` / `gh` 等常用别名，英文词拼错一两个字母（如 `mointor`）也找得到。目录也能搜，回车直接进入。
- **特殊链接有规矩**。内网地址和带端口的网址照常打开。`chrome://` 内部页只能打开扩展、书签、设置等 7 个指定页面，其他内部页和本地文件只能复制地址；`javascript:` 链接和带账号密码的网址既打不开，也复制不了。
- **界面安静**。没有壁纸、资讯和推荐；浅色、深色或跟随系统，网格或列表两种排列。
- **记住你的位置**。上次看的目录、侧栏展开和分组折叠状态都会保留，首页也能固定到指定目录。

## 它不会做的事

扩展只读取和监听书签，不会创建、修改、移动或删除书签，CI 里的 AST 检查（`scripts/check-readonly.mjs`）保证了这一点。它没有后台脚本、内容脚本和统计代码，页面的内容安全策略也禁止发起网络连接（`connect-src 'none'`）。

只申请三个权限：

| 权限 | 用途 |
|---|---|
| `bookmarks` | 读取书签并监听变化。安装时 Chrome 会提示「读取和更改书签」，这是该权限的固定说法，扩展只读不写。 |
| `favicon` | 从 Chrome 本机缓存读取网站图标，不会为此访问网站。 |
| `storage` | 在本机保存主题、视图、首页目录等偏好。 |

完整说明见 [PRIVACY.md](./PRIVACY.md)。

## 安装

需要桌面版 Chrome 134 及以上，界面只有简体中文。

直接从 [Chrome 应用商店](https://chromewebstore.google.com/detail/bookmark-native/gonchlbfbehkkfbghbdiooljmdenjfle) 安装，商店版会自动更新。

也可以手动加载：

1. 到 [Releases](https://github.com/zcp1997/chrome-nativemark/releases) 下载 `bookmark-native-<版本>-chrome.zip`（可用 `.sha256` 校验）解压到固定目录，或按文末「开发」从源码构建到 `.output/chrome-mv3`。
2. 打开 `chrome://extensions`，开启「开发者模式」，点「加载已解压的扩展程序」选中该目录。

手动加载的版本和商店版本扩展 ID 不同，从一个换到另一个时，主题、首页目录等偏好需要重设一次，书签不受影响。

## 快捷键

新标签页打开时，Chrome 会把焦点放在地址栏。按一次 `Tab`（焦点落到搜索按钮）或点一下页面，快捷键才会生效：

| 操作 | 按键 |
|---|---|
| 打开搜索 | `/` |
| 选择结果 | `↑` `↓` |
| 新标签页打开书签 / 进入目录 | `Enter` |
| 后台打开（搜索面板不关） | `⌘/Ctrl + Enter`、中键 |
| 一次折叠 / 展开当前目录全部分组 | `Alt / ⌥` + 点击分组折叠按钮 |
| 收起 / 展开侧栏 | `[` |
| 关闭弹窗或菜单 | `Esc` |
| 查看全部快捷键与规则 | `?` |

## 开发

需要 Node.js ≥ 22.13.0 和 pnpm。

```bash
pnpm install
pnpm dev       # 开发模式
pnpm build     # 生产构建，输出到 .output/chrome-mv3
pnpm verify    # 全量验证：类型检查、lint、只读门禁、单测、manifest/CSP/包体校验、真实 Chrome E2E
pnpm bench     # 真实扩展性能基准
```

发布时推送与 `package.json` 版本一致的 `v*` tag，CI 会构建、校验并创建 GitHub Release。架构、性能数据与已知边界见 [docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)。

## 维护

1.0 之后不再加功能。只有遇到 Chrome 升级或商店政策变化导致不能用、安全或隐私问题、功能错误或数据错乱，或者依赖发布安全公告，才会发 1.0.x 修复版。问题请提 [Issue](https://github.com/zcp1997/chrome-nativemark/issues)，变更见 [CHANGELOG.md](./CHANGELOG.md)。

## 许可

[MIT](./LICENSE)。打包进扩展的第三方依赖及其许可见构建产物中的 `THIRD_PARTY_NOTICES.txt`。

截图中的网站仅为演示书签，与本项目无关。
