# 隐私政策 / Privacy Policy

适用于 Chrome 扩展 **Bookmark Native**（源代码：<https://github.com/zcp1997/chrome-nativemark>）。
最后更新：2026-12-16

[English version below](#english)

## 简述

Bookmark Native 在你的设备本地读取和处理书签、网站图标与界面偏好。开发者不会接收、上传、出售或向任何第三方分享这些数据。本扩展没有统计、广告或远程代码，也不会主动向外部服务器发送请求。

## 读取哪些数据

| 数据 | 来源 | 用途 | 是否保存 |
|---|---|---|---|
| 书签的标题、网址和文件夹结构 | Chrome 书签（`bookmarks` 权限，只读使用） | 在新标签页上展示书签、在本地搜索书签 | 不另存，只在页面内存中使用 |
| 网站图标 | Chrome 本机的网站图标缓存（`favicon` 权限） | 在书签旁显示图标；在内存中分析图标颜色，判断深色或浅色主题下是否需要加底板 | 不保存图标；分析结果只在当前页面内存中使用 |

扩展只读取书签并监听书签变化，不创建、修改、移动或删除任何书签。Chrome 安装提示里"读取和更改书签"是 `bookmarks` 权限的统一说明文字。

扩展不读取你的浏览历史（没有申请 `history` 权限），也不读取书签的最近访问时间。

## 剪贴板

只有在你主动点击「复制」时，扩展才会把该书签的链接（本地文件书签则为本地文件地址）写入系统剪贴板。扩展从不读取剪贴板内容。

## 在本机保存哪些数据

以下数据只保存在你的浏览器本地（`chrome.storage.local` 与扩展页面的 `localStorage`），不会离开你的电脑：

- 界面偏好：主题（跟随系统 / 浅色 / 深色）、浅色背景色、网格或列表视图、侧栏是否收起、新标签页首页方式；
- 首页目录与上次浏览的目录的书签文件夹 ID；
- 侧栏文件夹的展开 / 收起状态和分组的折叠状态（只记录书签文件夹 ID）。

这些数据只用于下次打开新标签页时还原界面。删除扩展后 Chrome 会一并清除这些数据。

## 网络

扩展不会主动向外部服务器发送请求，扩展页面的内容安全策略也禁止脚本发起网络连接（`connect-src 'none'`）。网站图标来自 Chrome 本机缓存，不会为此访问网站。只有你主动打开书签（点击、回车、中键或后台打开）时，浏览器才会访问对应网站。

## 第三方

不使用任何第三方统计、广告、崩溃上报或云服务。不向任何人出售或转让数据。

## Chrome 应用商店用户数据政策

本扩展对数据的使用遵守 [Chrome 应用商店用户数据政策](https://developer.chrome.com/docs/webstore/program-policies/)，包括其中的"有限使用"（Limited Use）要求：书签数据只用于本扩展在商店页面和界面上说明的单一用途——用原生书签提供新标签页的浏览与搜索。

## 变更与联系

隐私政策如有变化，会更新本文件并在版本更新说明中注明。如有疑问，请在 GitHub 提交 Issue：<https://github.com/zcp1997/chrome-nativemark/issues>。

---

<a id="english"></a>

## Summary

Bookmark Native reads and processes your bookmarks, site icons and UI preferences locally on your device. The developer does not receive, upload, sell, or share this data with any third party. The extension has no analytics, ads, or remote code, and it does not send requests to external servers on its own.

## Data the extension reads

| Data | Source | Purpose | Stored? |
|---|---|---|---|
| Bookmark titles, URLs and folder structure | Chrome bookmarks (`bookmarks` permission, used read-only) | Show your bookmarks on the new tab page and search them locally | No, only held in page memory |
| Site icons | Chrome's local favicon cache (`favicon` permission) | Show an icon next to each bookmark; analyze its colors in memory to decide whether it needs a backing plate in the dark or light theme | Icons are not stored; the analysis result lives only in the page's memory |

The extension only reads bookmarks and listens for bookmark changes. It never creates, edits, moves, or deletes bookmarks. Chrome's install prompt says "Read and change your bookmarks" because that is the fixed wording for the `bookmarks` permission.

The extension does not read your browsing history (it does not request the `history` permission), nor when a bookmark was last used.

## Clipboard

Only when you click "Copy", the extension writes that bookmark's link (or its local file URL, for local file bookmarks) to the system clipboard. It never reads the clipboard.

## Data stored on your device

The following is kept only in your browser (`chrome.storage.local` and the extension page's `localStorage`) and never leaves your computer:

- UI preferences: theme (system / light / dark), light background color, grid or list view, sidebar collapsed, how the new tab chooses its start folder;
- the bookmark folder IDs of the pinned start folder and of the last folder you viewed;
- which sidebar folders and page sections are expanded or collapsed (bookmark folder IDs only).

This data is used only to restore the interface the next time you open a new tab. Chrome removes it when you uninstall the extension.

## Network

The extension does not send requests to external servers on its own, and its pages' content security policy blocks script-initiated connections (`connect-src 'none'`). Site icons come from Chrome's local cache, so no website is contacted for them. The browser visits a website only when you open a bookmark (click, Enter, middle-click, or open in background).

## Third parties

No third-party analytics, advertising, crash reporting, or cloud services are used. No data is sold or transferred to anyone.

## Chrome Web Store User Data Policy

The use of information received from Chrome APIs adheres to the [Chrome Web Store User Data Policy](https://developer.chrome.com/docs/webstore/program-policies/), including the Limited Use requirements. Bookmark data is used only for the extension's single purpose, described on its store page and in its interface: browsing and searching your native bookmarks on the new tab page.

## Changes and contact

If this policy changes, this file will be updated and the change noted in the release notes. Questions: open an issue at <https://github.com/zcp1997/chrome-nativemark/issues>.
