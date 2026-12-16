# Bookmark Native 开发方案 v1.3（v0.2.0 · 首页记忆 / 目录搜索 / 拼音按需 / 宽屏）

> **定位**：Chrome 桌面端原生书签增强新标签页扩展——以 Chrome 原生书签作为唯一事实来源，通过克制高审美的现代界面与本地智能搜索，构建零维护的个人导航页。
> **编制日期**：2026-12-15（v1.3 修订：同日，对应 v0.2.0；变更依据见 `docs/DEV_PLAN_v1.3.md`）
> **参考原型**：[`docs/prototype.html`](./prototype.html)

---

## 0. 已锁定产品决策（本版基线）

以下六项决策经多轮评审后正式锁定，作为 M1–M6 开发的强制约束：

| 维度 | 锁定决策 |
|---|---|
| **目标平台** | 仅支持 **Chrome 桌面端（`minimum_chrome_version: "134"`，Windows / macOS / Linux）**。不做移动端适配，暂不承诺 Edge / Brave / Arc 等衍生浏览器。**v1.3 起 Windows 签核降级为「CI 烟测 + 已知风险」**（无 Windows 真机，已记录于 CHANGELOG）；macOS 仍需真机签核。 |
| **数据与写边界** | **Native First + Local First + P0 严格只读**。不建独立数据库、不接管地址栏、不做访问频率排序、不做云同步/服务端、无后台常驻 Service Worker、零扩展主动外部网络请求。 |
| **首页混排策略** | 采用**分组视图**：**顶层直接收藏置顶 + 一级子文件夹分段**，各组内严格保留 Chrome 原生顺序；二级及更深子目录以紧凑目录芯片及侧栏进入，不递归平铺。 |
| **视觉与卡片密度** | 桌面宽松认图风格：默认 **70px（68–72px）** 宽松卡片网格（适配个人 <100 条书签的快速扫视），另提供 **46px 紧凑列表**切换；去 AI 味、低饱和纸墨/暖石墨质感，全部有意义文本对比度 ≥ 4.5:1。 |
| **点击与开窗规则** | 普通左键点击卡片 / 搜索 `Enter`：**前台新建标签页弹出**（保留当前 Bookmark Native 导航页不关掉；HTTP(S) 卡片走 `target="_blank" rel="noopener noreferrer"`，白名单内部页走 `chrome.tabs.create({ active: true })`）；中键 / `Cmd/Ctrl + Click` / 搜索 `Cmd/Ctrl + Enter`：**后台新标签页打开**（`active: false`，搜索面板保持打开）。 |
| **URL 安全白名单** | 仅 `http:` / `https:` 原生直开；额外将**七个内部页根地址**——`chrome://extensions/`、`chrome://flags/`、`chrome://inspect/`（含 7 个已批准片段 `#devices`、`#pages`、`#extensions`、`#workers`、`#service-workers`、`#other`，以及 v0.2.0 新增的 `#remote-debugging`）以及 v1.3 新增的 `chrome://bookmarks/`、`chrome://history/`、`chrome://downloads/`、`chrome://settings/`（仅根地址，子路径 / 查询 / 片段一律拒绝）——纳入精确白名单通过 `chrome.tabs` 安全打开（严禁按整个 `chrome:` 协议放行）。其余特殊协议与非法地址均不可导航、不可执行。扩展自建的「在书签管理器中打开」入口额外允许常量构造的 `chrome://bookmarks/?id=<纯数字目录 ID>`，书签中保存的同类 URL 仍按禁用处理。 |
| **搜索增强范围** | P0 保留**「全部书签 / 仅当前目录」范围切换**（每次打开面板复位为全部并实时同步当前目录含来源标识）；P0 前置小型高共识内置站点别名表（如 `b站 → 哔哩哔哩`、`gh → GitHub`、`cf → Cloudflare`、`gpt → ChatGPT`）。 |
| **Favicon 策略** | **P0 稳健策略**：真实图标 24px 直显（不套外框底槽），接受 Chrome 默认图标；仅在真正加载/解码失败或无图标 URL 时切换柔和中性底槽 + 字素排印 Monogram 占位。 |
| **首页目录（v1.3）** | 新标签页首页三种模式：**上次浏览的目录（默认）/ 书签栏 / 固定目录**。上次目录记录在 `localStorage` 的 `bn_last_folder`（仅主动导航时写入）；模式与固定目录 ID 存于 `chrome.storage.local` 并成组写入。已打开的页面不因其他标签页的导航或模式修改而跳转。 |
| **拼音按需加载（v1.3）** | 空闲新标签页**不加载** `pinyin-pro`；仅在搜索意图（悬停 / 聚焦搜索入口、按 `/`、打开搜索）时加载；书签和用户目录名都不含汉字时完全不加载。拼音未就绪时按 Enter 不会自动打开依赖拼音的猜测结果，就绪后由用户再按一次确认。 |
| **轻量化边界** | 面向百条级个人书签库优化首屏与维护成本：MVP **不预装** `Fuse.js`、`TanStack Virtual`、`ContextMenu` 或 Web Worker；保留干净演进接口，仅在大数据量实测需要时按需引入。 |

---

## 1. 功能范围与优先级

| 编号 | 需求 | 优先级 | 验收要点 |
|---|---|---|---|
| F01 | 接管桌面 Chrome 普通窗口新标签页 | P0 | 普通窗口 `Ctrl/Cmd+T` 展示本页；地址栏保持原生焦点，不抢占输入；隐身窗口按 Chrome 规范不覆盖 |
| F02 | 读取全部可访问原生书签树 | P0 | 保留标题、URL、ID、父子层级、同组原生顺序、`folderType`、`syncing`、`unmodifiable`；保留重复 URL 与空标题书签 |
| F03 | 实时监听原生书签变更 | P0 | 监听新增/修改/移动/删除/重排/导入；可见页防抖合并收敛，隐藏页恢复可见时同步 |
| F04 | 侧栏目录树、面包屑与分组视图 | P0 | 无限层级侧栏树（可手动折叠，支持桌面半屏分屏）、多根节点来源区分、面包屑、纯文件夹目录独立 H1、空目录状态 |
| F05 | 原生 Favicon 与排印占位 | P0 | 仅使用扩展本地 `/_favicon/`，零第三方图标服务；真实加载失败时显示字素 Monogram |
| F06 | 本地智能搜索、范围切换与高亮 | P0 | 中文/全拼/拼音首字母/目录拼音/英文缩写/域名与端口独立检索/安全路径/内置别名/单词容错；精准字素高亮；支持全部/当前目录切换 |
| F07 | 完整键鼠操作与 IME 防护 | P0 | 页内首焦点入口 + `/` 开搜索、`[` 折侧栏、`?` 帮助、`↑↓/Enter/Cmd(Ctrl)+Enter/Esc`；中键覆盖锚点、白名单按钮与搜索项；输入法组合态严禁误提交 |
| F08 | 浅色 / 深色 / 跟随系统主题 | P0 | 缓存有效时首帧无闪屏（Anti-FOUC）；`chrome.storage.local` 持久化并跨标签页同步 |
| F09 | 宽松网格（70px）与紧凑列表（46px） | P0 | 视图偏好持久化；保留原生链接语义；列表首尾行焦点轮廓完整可见不被裁切 |
| F10a | 卡片显式复制 URL | P0 | Hover/焦点显现独立复制按钮，不劫持原生 `<a>` 右键菜单；显式处理剪贴板成功与权限拒绝 |
| F10b | 编辑书签（改名/移目录/删书签） | 延后独立评估 | 涉及写权限、受管节点保护、冲突与撤销风险，MVP 严禁包含 |
| F12 | 新标签页首页目录（上次 / 书签栏 / 固定） | P0（v0.2.0） | 「外观与偏好」菜单单选切换；当前目录 H1「设为首页」按钮；固定目录被删时启动回退书签栏并在菜单中显示失效状态；冷启动无「先书签栏再跳转」的闪动 |
| F13 | 在书签管理器中打开目录 | P0（v0.2.0） | 当前目录 H1 与一级分组标题提供入口；只接受当前快照中纯数字 ID 的目录；中键 / ⌘Ctrl+点击后台打开；打开前复核目录仍有效 |
| F14 | 目录搜索 | P0（v0.2.0） | 结果顶部独立「目录」组（最多 5 条，显示父路径）；Enter / 点击切换到该目录并聚焦 H1；目录不支持后台打开 |
| F15 | 网格方向键导航、打字即搜、展开折叠状态记忆 | P1（可延后到 0.2.x） | 见 DEV_PLAN v1.3 M5.4-5 / M5.4-6 |
| F11 | 用户自定义别名、文件夹批量打开 | P2 | 用户别名仅按本地 ID 存储、删除清理、不跨设备关联；批量打开需预告数量、剔除禁用项并二次确认 |

### 1.1 严格只读边界与全入口 CI 门禁
- Chrome 的 `bookmarks` 权限在安装时浏览器会提示可读取和修改书签，`README.md` 已明确向用户披露当前版本严格只读。
- **全生产代码覆盖**：CI 静态与 AST 门禁必须覆盖**全部可进入生产构建的目录与产物**：
  - `entrypoints/**`
  - `src/**`
  - `public/**` 中的可执行脚本
  - 构建输出目录中生成的额外生产入口
- **两层静态约束**：
  1. 除唯一只读适配器 `src/platform/chrome/bookmarks.readonly.ts` 外，禁止任何生产文件引用 `chrome.bookmarks`、`browser.bookmarks` 或 WXT `fakeBrowser` / 包装器中的书签接口。
  2. 只读适配器内部仅允许调用 `getTree`（及只读事件监听 `onCreated/onRemoved/onChanged/onMoved/onChildrenReordered/onImportBegan/onImportEnded`），禁止任何 `create / update / move / remove / removeTree`（同时覆盖解构调用与别名引用）。
- 测试造数夹具严格隔离于 `tests/`，禁止被任何生产入口依赖或打入发布 ZIP。

---

## 2. 交互规范与视觉设计系统

### 2.1 新标签页焦点与快捷键合同
Chrome `chrome_url_overrides.newtab` 打开时默认将焦点置于地址栏（Omnibox）。本扩展**绝不**使用 reload / iframe hack 抢占地址栏焦点，也不将平台冲突键 `Ctrl/Cmd + K` 承诺为跨平台通用入口。

| 场景 | 交互 / 按键 | 规定行为 |
|---|---|---|
| Chrome 地址栏获焦 | `Ctrl/Cmd + T`、`Ctrl/Cmd + L`、直接键入 | 100% 交由浏览器原生处理 |
| 页面获焦（非输入态） | 点击搜索框、页内首个 Tab 焦点入口、`/` | 打开搜索模态框；排除 `input/textarea/select/contentEditable`、修饰键、长按与 IME 组合态 |
| 页面获焦（非输入态） | `[`、`?`、`Esc` | `[` 切换侧栏展开/收起；`?` 打开快捷键说明；`Esc` 关闭主题菜单或悬浮提示 |
| 搜索面板（输入框获焦） | `↑` / `↓` | 仅在输入框处理；跳过禁用项、到端点停止、自动滚入可视区，更新 `aria-activedescendant` |
| 搜索面板（输入框获焦） | `Enter` | 前台新建标签页弹出选中项并关闭面板（保留当前导航页；空结果或禁用项无动作）。选中项为**目录**时切换到该目录并聚焦 H1。拼音未就绪、选中项为自动选择且查询全是 ASCII 字母词时进入等待：状态栏提示「拼音索引加载中…」，就绪后改为「拼音已就绪，按 Enter 打开」，不自动打开；单词查询的 Tier0 首选 ≥ 86 分或整名命中目录时直接打开 |
| 搜索面板（输入框获焦） | `⌘+Enter` (macOS) / `Ctrl+Enter` (Win/Linux) | 后台新标签页打开选中项；**面板保持打开，查询词、选中项与滚动位置不变**，在面板状态区给予清晰反馈 |
| 搜索面板（任意元素） | `Tab` / `Shift+Tab`、`Esc` | 原生 `<dialog.showModal()>` 焦点闭环；在「范围切换」按钮按 `Enter` 仅切换范围，绝不触发书签打开；`Esc` 非 IME 组合态时关闭并还焦给触发元素 |
| 卡片与搜索结果 | 左键、中键、`⌘/Ctrl+点击`、原生右键 | HTTP(S) 卡片为标准 `<a href>` 保留原生中键/右键；白名单内部页 `<button>` 与搜索项 `role="option"` 显式绑定 `auxclick`（`button === 1`）支持中键后台打开，不重复绑定普通锚点 |

**焦点恢复规范**：局部重绘不得让焦点回落 `document.body`：
- 折叠/展开分组 → 焦点留在对应折叠按钮；
- 进入目录（侧栏/面包屑/子目录芯片） → 焦点移至当前目录标题或内容起点；
- 快捷键 `[` 收起侧栏且当前焦点在侧栏内 → 焦点移回顶栏侧栏切换按钮，并为隐藏侧栏设 `inert`；
- 当前浏览节点被删除 → 回退至最近有效祖先并同步聚焦。

**IME 组合输入保护**：同时监听 `compositionstart`、`compositionend`、`KeyboardEvent.isComposing`、`e.keyCode === 229`，并在 `compositionend` 后设置 **35ms 冷却窗口**抑制紧随其后的确认回车事件；在 `dialog` `cancel` 事件中于 `isComposing` 时调用 `preventDefault()` 防止组合态按 `Esc` 误关面板。

### 2.2 视觉与去 AI 味卡片规范（详见 `docs/prototype.html`）
- **美学原则**：Editorial Desktop Utility（编辑排版 × 精密桌面工具）。**严禁**紫蓝渐变、发光霓虹、毛玻璃叠加、无意义仪表盘统计卡片、问候语和彩色胶囊堆砌。
- **色彩与对比度**：
  - 浅色：默认暖纸白画布 `#F9F8F5`、侧栏 `#F2F1EC`、纯白卡面 `#FFFFFF`、细发丝线边框；正文 `#1C1C19`、次要域名 `#5C5C56`（对比度 > 6:1）。浅色模式下额外提供 4 套 shadcn 经典中性画布供外观菜单切换：**纯白（Neutral `#FFFFFF`）**、**锌灰（Zinc `#F4F4F5`）**、**青岩（Slate `#F1F5F9`）**、**暖石（Stone `#F0EEE9`）**，均满足 WCAG AA 对比度且具备防闪屏首帧恢复。
  - 深色：温润石墨画布 `#141413`、侧栏 `#10100F`、卡面 `#1B1B19`；正文 `#EFEEE9`、次要域名 `#9C9B94`（对比度 > 6:1）。
  - 图标层次：左上角品牌标志使用实心砖红书签徽记；侧栏根目录统一使用 1.65px 线性图标区分（`书签栏` 为顶栏线性图标、`其他书签` 为框内书签图标、`移动设备书签` 为移动设备线性图标），避免品牌标志与书签栏图标重复。
  - 强调色：仅在当前选中目录与焦点轮廓使用克制砖红（浅 `#B54426` / 深 `#E58262`）；搜索高亮使用纸面暖黄荧光笔质感（浅 `#FAE3A2` / 深 `rgba(224,178,76,0.28)`）；禁用提示文字单独满足可读对比度，不用全局低透明度削弱文字清晰度。
- **卡片与桌面分屏规范（默认 70px 宽松卡片 / 可选 46px 紧凑列表）**：
  - 桌面宽屏按 `.scroll-area` 容器宽度 4–6 列（≥ 1360px 5 列、≥ 1640px 6 列，内容最大宽度 1760px），桌面半屏分屏（如 720px 宽）保证至少 2 列显示（两列容器阈值 ≤ 440px，且在较窄桌面窗口仍保证工具栏无横向裁切）；紧凑列表使用内嵌轮廓或负值 `outline-offset` 防止首尾行焦点轮廓被容器裁切。
  - 左侧 **26px 图标区**：真实 Favicon 以 24px 直显无外框；仅缺失/失败时显示 26px 柔和中性底槽 + 全路径 `Intl.Segmenter` 字素 Monogram（ASCII 与非 ASCII 统一走字素切分，防止 `A🚀` 切断代理项）。
  - 右侧双行信息：第一行 14px 标题单行省略（仅实际截断或有禁用原因时延迟 320ms 展示安全 Tooltip）；第二行 12px `host:port`（保留自托管端口号）。
  - 空标题书签：主行显示 `host:port`，副行显示安全 `pathname` 或所属目录，并附克制「无标题」小标，不重复两行域名、不遮挡禁用警告。
  - Hover 复制按钮：仅 `:hover` / `:focus-within` 浮现，常态不挤压长标题；`aria-label` 含具体书签名称；列表态预留足够右侧缓冲避免遮挡域名尾部。
- **分组视图渲染规则**：
  - 当前浏览目录**始终拥有独立的主标题（`H1`）**，即使该目录下只有子文件夹、没有直接书签，也不得将首个子文件夹冒充为主标题；所有子文件夹均保留可进入的标题按钮。
  - 直接书签置顶展示（组内严格保留原生 `children` 顺序），其下按原生顺序逐一展示一级子文件夹区块（独立折叠态）；二级及更深子目录以紧凑目录芯片呈现。

---

## 3. 系统架构、数据模型与实时同步

### 3.1 技术栈与工程结构
- **技术选型**：`WXT + Vite + Manifest V3`、`React 19 + TypeScript strict`、`Tailwind CSS v4`（或纯 CSS Tokens 二选一作为唯一主样式体系）、`Lucide React`（按需导入）、`pinyin-pro`（动态导入懒加载）、`pnpm + Vitest + Playwright + GitHub Actions`。
- **不引入**：Next.js、Redux、Fuse.js、TanStack Virtual（MVP）、ContextMenu、独立数据库、后台 Service Worker。

```text
bookmark_native/
  docs/
    DEV_SPEC.md               # 本开发方案
    prototype.html            # 桌面端定稿交互原型
  public/
    theme-init.js             # 独立同步脚本（WXT Assets 原样复制至产物根，零内联脚本防闪屏）
  entrypoints/
    newtab/
      index.html              # <head> 顶部引入 <script src="/theme-init.js"></script> + main.tsx
      main.tsx
      App.tsx
  src/
    platform/chrome/
      bookmarks.readonly.ts   # 唯一允许引用 Bookmarks API 的只读适配器
      favicon.ts              # /_favicon/ URL 构造与 DPR 尺寸计算
      navigation.ts           # 安全跳转、白名单 tabs API（显式 tabId/windowId 与全异常保护）
      settings.ts             # chrome.storage.local 权威读写与单向缓存维护
    domain/
      types.ts                # FolderEntry / LinkEntry / BookmarkSnapshot / UrlClassification
      snapshot.ts             # 迭代 DFS 构建、多根来源消歧、分组视图投影
      urlPolicy.ts            # URL 解析、凭据拦截、HTTP(S) + 严格常量白名单
    sync/
      coordinator.ts          # 订阅、防抖/maxWait、双序号导入状态机、失败退避
    search/
      normalize.ts            # NFKC + Intl.Segmenter 字素区间映射
      phonetics.ts            # 懒加载 pinyin-pro 整句分词（书签标题 + 唯一目录名）
      aliases.ts              # P0 小型内置高共识站点别名表（严格域名后缀边界匹配）
      fuzzy.ts                # 预分词带状有界 Damerau-Levenshtein (OSA)
      engine.ts               # 双阶段渐进索引、两层排序、范围过滤与高亮合并
    ui/
      sidebar/                # 无限层级目录树、多根来源标识、快捷键说明入口
      workspace/              # 顶栏、面包屑、分组区块、70px 卡片、46px 列表、空/错态
      search/                 # 原生 <dialog>、ARIA combobox、范围切换（防溢出）、IME 守卫
  tests/
    fixtures/                 # 合成书签树、多根/受管/异常 URL 夹具（与生产依赖图完全隔离）
    unit/
    integration/
    e2e/
  scripts/
    assert-manifest.mjs       # 校验生产 manifest、权限精确集合、无测试 key、theme-init.js 存在且同步
    check-readonly.mjs        # AST 扫描 entrypoints/**、src/**、public/** 严禁书签写 API
    check-bundle.mjs          # 按唯一产物校验首屏与全量 gzip 预算
  .github/workflows/
    ci.yml
    release.yml
```

### 3.2 核心领域模型（迭代 DFS + 多根消歧）

```ts
export type BookmarkOrigin = 'managed' | 'account' | 'local' | 'unknown';

export type UrlClassification =
  | {
      readonly tier: 'http';
      readonly canOpen: true;
      readonly canCopy: true;
      readonly safeHref: string;
      readonly hostname: string;      // 规范化纯主机名（用于严格域名边界匹配）
      readonly port: string;          // 显式端口（如 '8080'，无则 ''）
      readonly hostLabel: string;     // 展示用 host[:port]（去 www.）
      readonly safePath: string;      // 仅安全 pathname，不含 query/hash
      readonly reason: '';
    }
  | {
      readonly tier: 'internal-allow';
      readonly canOpen: true;
      readonly canCopy: true;
      readonly safeHref: AllowedInternalUrl; // 七个内部页根地址常量（extensions / flags / inspect / bookmarks / history / downloads / settings）及 inspect 的 7 个已批准片段常量
      readonly hostname: AllowedInternalHost; // extensions | flags | inspect | bookmarks | history | downloads | settings
      readonly port: '';
      readonly hostLabel: string;
      readonly safePath: '';
      readonly reason: '白名单内部页';
    }
  | {
      readonly tier: 'file';
      readonly canOpen: false;
      readonly canCopy: true;
      readonly safeHref: null;
      readonly hostname: '';
      readonly port: '';
      readonly hostLabel: string;     // 仅文件名，不暴露完整本机路径
      readonly safePath: '';
      readonly reason: '浏览器限制直开本地文件，可显式复制地址';
    }
  | {
      readonly tier: 'blocked';
      readonly canOpen: false;
      readonly canCopy: boolean;      // 非白名单 chrome:// 允许显式复制，脚本/非法 URL 严禁复制
      readonly safeHref: null;
      readonly hostname: '';
      readonly port: '';
      readonly hostLabel: string;
      readonly safePath: '';
      readonly reason: string;
    };

export interface FolderEntry {
  readonly kind: 'folder';
  readonly id: string;
  readonly parentId: string | null;
  readonly title: string;
  readonly displayTitle: string;
  readonly order: number;
  readonly folderType?: string;
  readonly syncing?: boolean;
  readonly unmodifiable?: 'managed';
  readonly origin: BookmarkOrigin;
  readonly originTag: string;
  readonly disambiguatedLabel: string;
  readonly childIds: readonly string[];
  /** 半开 Euler 区间 [linkStart, linkEnd)，对应 BookmarkSnapshot.linkIds 切片（O(1) 空间） */
  readonly linkStart: number;
  readonly linkEnd: number;
}

export interface LinkEntry {
  readonly kind: 'link';
  readonly id: string;
  readonly parentId: string;
  readonly title: string;
  readonly displayTitle: string;
  readonly isUntitled: boolean;
  readonly rawUrl: string;
  readonly order: number;
  readonly syncing?: boolean;
  readonly unmodifiable?: 'managed';
  readonly urlInfo: UrlClassification;
}

export interface BookmarkSnapshot {
  readonly revision: number;
  readonly rootIds: readonly string[];
  readonly byId: ReadonlyMap<string, FolderEntry | LinkEntry>;
  /** 前序 DFS 链接列表：通过 getDescendantLinkIds() 读取目录切片、通过 getLinkPathStr() 按需生成路径 */
  readonly linkIds: readonly string[];
}
```

- **迭代 DFS 构建**：显式栈前序遍历 `chrome.bookmarks.getTree()`，防止极端深树递归爆栈；同组按 `children` 数组顺序维护，绝不硬编码根节点 ID 或本地化名称。
- **多根来源消歧**：来源判定遵循 `unmodifiable === 'managed' || folderType === 'managed' → 'managed'`，否则 `syncing === true → 'account'`、`syncing === false → 'local'`、缺失 → `'unknown'`（不以 `syncing` 推断 `folderType`）。同名同源追加序号，并将来源并入无障碍名称、搜索路径与范围切换按钮文案。
- **失效目录回退**：正在浏览目录被删或根节点动态消失时，沿**旧快照祖先链**逐级查找最近有效祖先，最终回退默认根。

### 3.3 实时同步状态机与双序号导入保护
为避免导入期间大量受抑制的 `onCreated` 持续作废并发删除/移动触发的 `getTree()`，状态机明确拆分为两套序号：

```ts
interface SyncState {
  lifecycleToken: number;     // 卸载即失效
  mutationSeq: number;        // 全部书签事件计数（用于诊断）
  invalidateSeq: number;      // 仅由需要立即刷新的变更递增（决定当前读取是否失效）
  committedRevision: number;
  inFlight: boolean;
  dirty: boolean;
  importing: boolean;
  pendingImportCount: number;
  importStartedAt: number | null;
  lastImportEventAt: number | null;
  consecutiveFailures: number;
}
```

1. **订阅先于首读**：挂载时先注册全部 7 个监听，再执行首次 `getTree()`；React StrictMode 重挂载须完整清理同一监听引用与计时器。
2. **普通变更防抖与竞态**：非导入抑制事件到达时 `mutationSeq++`、`invalidateSeq++`、`dirty = true`，按 **80–100ms 尾防抖 + 300ms maxWait** 发起至多 1 个在途 `getTree()`。返回时若已卸载或 `requestInvalidateSeq < state.invalidateSeq` 则丢弃；在 `finally` 中仅当 `dirty === true && lastRequestSucceeded` 才立即合并补读，**读取失败时停止自动忙循环，保留 `dirty = true` 与显式重试入口（仅在用户点击重试、恢复可见或后续新事件触发时按退避重新尝试）**。
3. **隐藏页延迟同步**：`document.visibilityState === 'hidden'` 时仅记录 `dirty = true` 并取消非必要索引工作；`visibilitychange` 恢复可见或 `pageshow` 时合并执行一次权威校验。
4. **导入契约与看门狗矩阵**：
   - 收到 `onImportBegan`：设 `importing = true`，**同时初始化 `importStartedAt = now` 与 `lastImportEventAt = now`**，启动 5 秒静默计时器（确保即使 `began` 后没有任何 `onCreated` 也能解除永久等待）。
   - 导入期间收到 `onCreated`：`mutationSeq++`、`pendingImportCount++`、`lastImportEventAt = now` 并重置 5 秒静默计时器，**不递增 `invalidateSeq`**（从而不作废并发删除/移动的读取）。
   - 导入期间收到 `onRemoved / onChanged / onMoved / onChildrenReordered`：照常递增 `invalidateSeq` 并走普通防抖刷新。
   - **连续 5 秒静默超时**：执行一次合并权威校验并解除无限期抑制进入可恢复态（若当前页面处于隐藏态，推迟至恢复可见时执行）。
   - **导入总耗时（`now - importStartedAt`）超过 20 秒**：顶部展示克制提示「书签导入同步中」，不武断宣告导入结束。
   - 收到 `onImportEnded`（无论此前是否收到 `began`，或迟到/重复到达）：幂等清除 `importing` 与计时器，递增 `invalidateSeq` 并触发最终权威校验（隐藏态推迟至可见）。
5. **异常态与陈旧节点保护**：
   - 首读失败与「书签为空」严格区分，展示错误提示与重试按钮。
   - 后续刷新失败时保留已验证安全 `http/https` 卡片可点击，顶部显示「同步失败 · 点击重试（当前为上次快照）」横幅；但对**已知被删除或 URL 已变更**的条目立即暂停激活（基于原生 `removeInfo.node` 子树与 `rawUrl` 精确对比，搜索提交前复核快照节点状态）。
   - **失效节点（v1.3）**：`invalidatedIds` 从「失效链接」扩为「失效节点」，删除子树时链接与后代目录 ID 一并写入。所有目录入口（侧栏、面包屑、子目录芯片、目录搜索结果、书签管理器入口、设为首页、启动解析固定目录）执行前都通过 `isFolderLive`（存在于实时快照、是目录、不在 `invalidatedIds`）复核，失败时提示「该目录已被删除或移动，正在刷新」。
   - **正常删除零红字闪烁约定**：正常 90ms 防抖合批同步窗口内（`refreshError === null`），已标记失效的节点立即静默移除 `href` / 导航 / 复制能力，但不渲染红色「已变更」徽章或虚线边框，避免正常删书签时短暂闪现红字；仅在刷新真正失败（`refreshError !== null`）滞留页面时展示红色警示状态。

### 3.4 主题防闪屏（Anti-FOUC）与单向存储架构
- **唯一权威源**：`chrome.storage.local` 存经校验的 `theme`、`lightBg`、`viewMode`、`sidebarCollapsed`，以及 v1.3 新增的 `homeFolderMode`（`last` / `bookmarks-bar` / `fixed`）与 `homeFolderId`（两者成组写入，都确认后才算成功，失败回滚并提示「保存失败，请重试」）。
- **有意偏离（v1.3）**：`bn_last_folder`（上次主动浏览的目录 ID）只存在 `localStorage`，不写入 `chrome.storage.local`。它是可丢失的界面状态，丢失只会退回书签栏；独立键、只在主动导航时写，跨标签页「同键后写者胜」，不会覆盖其他字段。启动时与书签树、设置并行读取，快照到达后最多再等设置 150ms，超时先按「上次目录」解析，设置迟到且结果不同、用户也未导航时才重解析一次。
- **同步首帧脚本（WXT Assets 实测合规路径）**：将极简纯 JS 放置于 **`public/theme-init.js`**，由 `entrypoints/newtab/index.html` `<head>` 顶部通过 `<script src="/theme-init.js"></script>` 同步加载（位于主模块之前，无 `async`/`defer`/`type="module"`）。
- **单向数据流与冷缓存边界**：
  ```text
  用户操作修改设置 → 写入 chrome.storage.local（唯一权威）
                    ↓
      chrome.storage.onChanged（按设置键维护独立事件代次）
                    ↓
      更新 React UI 状态 + 单向覆写 localStorage 首帧只读缓存（bn_theme_cache / bn_light_bg_cache）
  ```
  1. **缓存有效**：`public/theme-init.js` 首帧同步读取 `localStorage` 并设置 `document.documentElement.dataset.tone` 与 `dataset.lightBg`，确保首个可见帧即为目标主题与浅色画布。
  2. **缓存缺失或损坏**（如清缓存后首次启动）：首帧先回退系统 `prefers-color-scheme` 与默认 `paper` 画布；权威值读取成功后立即应用并**即使未触发 `storage.onChanged` 也必须重建 `localStorage` 缓存**。
  3. **权威读取失败**：限时回退系统主题并记录告警，绝不永久白屏。
  4. **按设置键维护事件代次与独立水合状态**：`theme`、`lightBg`、`viewMode`、`sidebarCollapsed` 各自独立判重，`theme` 与 `lightBg` 水合状态解耦；仅已权威确认的值可写入首帧缓存，严禁反向将 `localStorage` 写回 `chrome.storage.local`。

### 3.5 安全导航、严格白名单、Favicon 与生产 CSP
- **精确内部页白名单（`urlPolicy.ts`）**：
  - 严格校验 `BookmarkTreeNode.url` 返回的原始字符串（先拒控制字符再 `trim()`，注：Chrome 保存书签阶段可能预先规范化部分路径，扩展仅针对 API 返回字符串做精确校验），**仅允许精确匹配** `chrome://extensions`、`chrome://extensions/`、`chrome://flags`、`chrome://flags/`、`chrome://inspect`、`chrome://inspect/`、v1.3 新增的 `chrome://bookmarks`、`chrome://history`、`chrome://downloads`、`chrome://settings`（各含带 / 不带尾斜杠两种写法，仅根地址）及 `chrome://inspect/` 官方内置标签页（`#devices`、`#pages`、`#extensions`、`#workers`、`#service-workers`、`#other`、`#remote-debugging`，大小写不敏感）；**凡包含凭据（`@`）、显式端口（`:8080`）、`?`（含空 `?`）、未列举的 `#` 或多余路径/点段（如 `/a/../`）一律拒绝**。
  - 导航阶段**仅使用预定义常量**（七个根地址常量 `'chrome://extensions/'`、`'chrome://flags/'`、`'chrome://inspect/'`、`'chrome://bookmarks/'`、`'chrome://history/'`、`'chrome://downloads/'`、`'chrome://settings/'`，或 inspect 精确白名单 `#tab` 常量；书签管理器入口另用常量构造的 `chrome://bookmarks/?id=<数字>`），绝不直接透传原始输入字符串。
- **`chrome.tabs` 导航与全异常合同（`navigation.ts`）**：
  - 普通 `http/https` 卡片直接使用原生 `<a href target="_blank" rel="noopener noreferrer">`（左键前台新标签弹出、中键/`⌘+Click` 后台打开、完整保留原生右键菜单）。
  - 白名单内部页（七个根地址）、书签管理器入口以及搜索面板的键盘打开统一调用 `chrome.tabs.getCurrent()` 校验来源 `tab.id` 与 `tab.windowId`（均为非负整数），再显式调用 `await chrome.tabs.create({ url: safeHref, windowId: tab.windowId, active: !inBackgroundTab })`（无需声明 `tabs` 权限，且绝不调用无目标 `tabs.update()`）。
  - **统一异常处理**：若 `getCurrent()` 返回空值、来源标签/窗口 ID 无效、扩展上下文失效或 `tabs.create` Promise 拒绝，**立即停止操作、保留当前状态并给出明确提示**。同时防止并发或按键长按重复创建多个标签页。
- **Favicon（`favicon.ts`）**：仅对 `http` 级书签使用 `chrome.runtime.getURL('/_favicon/')`（`searchParams.set` 传参，`size` 按 DPR 取 32/64；剥离 `#hash`，保留路径与 query）。加载失败时切换字素 Monogram，防 `onerror` 递归。
- **生产 MV3 CSP（已在 Chrome 134/148 实测通过）**：
  - 仅生产 manifest 启用：`script-src 'self'; object-src 'none'; connect-src 'none'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-src 'none'`（开发环境保留 Vite HMR）；生产 manifest 权限严格限定 `["bookmarks", "favicon", "storage"]`。

---

## 4. 本地智能搜索引擎设计

### 4.1 双阶段渐进索引
1. **Tier 0（同步）**：随快照构建基础索引——NFKC + 小写折叠的标题、**独立拆分的 `hostname` / `port` / `hostWithPort`**、安全 `pathname`、仅源自 `urlInfo.safeHref` 的规范化完整 URL 元数据（保留路径/参数大小写与尾斜杠语义用于精确匹配，绝不索引被拦截/含凭据 URL）、目录路径、`Intl.Segmenter` 字素区间映射、英文 CamelCase/分隔符首字母、预分词英文单词、P0 内置站点别名（**严格域名边界校验**：`hostname === rule.matchHost || hostname.endsWith('.' + rule.matchHost)`，绝不使用 `includes()`）。
2. **Tier 1（按搜索意图加载，v1.3）**：基础索引只依赖快照，拼音增强在其上叠加，拼音就绪不会重建基础索引；整句短语结果进入页面级缓存（上限 5,000 条，按插入顺序淘汰）。动态 `import('pinyin-pro')`，对含汉字的**书签标题与唯一目录名**均执行整句分词无声调转换，建立汉字到原文字素 UTF-16 半开区间映射；完成时按 `treeRevision + queryId + scopeId` 校验有效后无感刷新结果，保留当前已选书签 ID。

### 4.2 评分、两层排序、容错与分页
查询经 NFKC 规范化、空白切分并去重，多词 **AND**、单词跨字段取最高分。区分 **CJK 单字放行**与 **ASCII 单字限噪**（单字母/数字仅匹配标题或主机前缀）；过滤纯 TLD（如 `.com`、`.net`）时**不得删除端口匹配能力**（输入 `8080`、`:8080`、`9090` 均能命中对应端口书签）。

| 层级 | 匹配类型 | 初始分值 | 说明 |
|---|---|---:|---|
| 直接命中层 | 标题完全匹配 / 完整 URL 精确匹配 / 标题前缀 | 100 / 96 / 95 | 支持整串标题与粘贴完整 URL（含协议、`www.`、`host+path`、UTF-8 编码路径与白名单内部页），并屏蔽 `https://` / `www.` 等纯协议噪声 |
| 直接命中层 | 完整主机 / 主机+路径前缀 / 主机前缀 | 92 / 90 / 88 | 含端口，剔除 `www.` 与纯 TLD 噪声 |
| 直接命中层 | 英文词首 / CamelCase 段首前缀（v1.3，标题不以该词开头时） | 89（≥ 3 字符）/ 84（2 字符） | 如 `guard` → WireGuard、`seek` → NodeSeek；2 字符低于别名，避免 `cf` 之类被抢占 |
| 直接命中层 | P0 内置站点别名 | 87 | 优先于中段拼音首字母，避免 `cf` 被无关词中段（如“除复”）抢占首位 |
| 直接命中层 | 英文首字母 / 拼音首字母（词首优先，中段降权） | 86 / 85（中段 74） | ≥ 2 字符；词首命中优先于任意中段子串 |
| 直接命中层 | 标题包含 / 拼音全拼（标题与目录） | 82 / 76 | 拼音全拼支持部分音节串，映射精确汉字区间 |
| 直接命中层 | 主机或端口包含 / 目录路径 / 安全路径 | 72 / 55 / 48 | 端口独立检索；`vps ip` 分别高亮目录与标题 |
| 容错回退层 | 预分词有界 OSA 近似拼写 | ≤ 60 | **仅当直接 AND 结果为空**时启用；最多允许 1 个含字母的 4–24 位拉丁词（纯数字端口与 IP 地址不参与拼写容错） |

- **有界 Damerau-Levenshtein（OSA）**：对预分词英文标题单词计算（相邻换位代价为 1，长度 4–5 允许距离 ≤ 1，长度 6–24 允许距离 ≤ 2），滚动数组 + 长度差剪枝 + 早停。
- **稳定排序键**：`wholeTitleExact DESC → directTier DESC → (avgTokenScore + wholeContainsBonus) DESC → originalDfsOrder ASC → id ASC`，其中 `wholeContainsBonus` 固定为 **`+6`**（仅在多词查询 `tokens.length >= 2` 且整串非完全相等但被真实标题连续包含时生效，防止单词子串命中膨胀后抢占别名/缩写首位）。
- **目录结果（v1.3）**：与书签结果是两个独立集合（`runBookmarkSearch` 返回类型不变），仅按目录名匹配：完全相等 100 / 前缀 95 / 拼音首字母段首 85 / 包含 82 / 全拼 76 / 中段首字母 74，多词须全部命中，最多 5 条；「仅当前目录」范围下只返回当前目录的严格后代目录。默认选中：有可打开书签且存在整名相等的目录、而最佳书签得分 < 82 时选目录，否则选第一个可打开书签；没有书签时选第一个目录；用户主动选择过的项在结果刷新后保留。
- **激活一致性（v1.3）**：激活任意结果时，在按键当下和 `tabs.getCurrent()` 返回后、`tabs.create()` 之前各检查一次：搜索会话未变、查询代次未变（`a → ab → a` 视为不同代次）、结果索引 revision 等于当前快照 revision、目标仍有效（书签比对 `rawUrl`，目录用 `isFolderLive`）。任一不满足即不打开，提示「结果已更新，请重新确认」。
- **范围切换与可达性**：范围切换按钮设最大宽度与省略号（防超长目录名把输入框挤成 0px），文案含来源消歧（如 `仅 书签栏·账号`），每次切换递增 `queryId`（或绑定 `scopeId`），每次重新打开面板复位为全部书签。结果超过 50 条时提供可键盘操作的「加载更多」入口（且若前 50 条均禁用而后续存在可打开项时确保可达）。

---

## 5. 性能预算、开发里程碑与验收门禁

### 5.1 性能与包体预算（区分先导小样、建议目标与正式实测）
> 注：前期在隔离环境以 esbuild 测得 React 19 + pinyin-pro + cmdk 裸依赖合计约 243 KB gzip（不含业务代码与样式），本表据此制定正式扩展的建议目标门槛，所有数值均须在 M1/M5 基于真实 WXT 生产产物按统一统计方法实测校准（1 KB = 1,000 字节，并同时报告 KiB）。

| 指标 | 建议验收门槛 | 测量方法与口径 |
|---|---|---|
| 首屏包体（JS + CSS + preload） | **gzip ≤ 120 KB**（挑战 ≤ 100 KB） | 按唯一生产产物核算，含 `public/theme-init.js` 与 preload |
| 完整包体（含异步拼音字典） | **gzip ≤ 300 KB**（优化目标 ≤ 250 KB） | 全部唯一生产 JS/CSS/字典产物合计 |
| 暖 / 冷首屏可用（P95） | **≤ 250ms / ≤ 600ms** | 固定设备与构建 hash；100 条（主目标）及 1,000 条各 30 次独立导航，以首批真实卡片可点击为准，最近秩取 P95 |
| 搜索输入到结果绘制（P95） | **≤ 30ms（100 条）/ ≤ 50ms（1k 条）** | 分别报告基础索引就绪与首次拼音可用延迟；含高亮与 DOM 绘制 |
| 同步收敛延迟（P95） | **≤ 500ms（1k 条）** | 本地变更书签到可见页绘制完成（含防抖） |
| 内存与外联 | **GC 后堆 ≤ 35 MB（1k 条）；零扩展主动外联** | 静置、缺图、搜索、多开标签页均无轮询与主动外联 |

> **基准口径（v1.3）**：`pnpm bench`（`tests/perf/bench.mjs`）在真实扩展中采集上表指标，`real100` / `mixed1k` 各 30 次，最近秩 P95；结果见 `docs/perf/`（基线 `baseline-2026-12.md`，v0.2.0 复测 `v0.2.0.md`）。CI 中 `pnpm bench:ci` 超出预算 20% 只告警不阻塞。

### 5.2 开发里程碑与硬性验收断言（M1–M6）
- **M1 工程骨架与最小切片**：WXT + React 19 + TS strict + `public/theme-init.js` + 生产 CSP + 只读 `bookmarks` 适配器 + CI。
  - **M1 硬性断言**：① 生产产物根存在 `theme-init.js`；② `newtab.html` 引用路径可解析且位于主模块前，无 `async`/`defer`/`module`；③ Chrome 134/148 生产扩展实测主模块执行前已存在有效 `dataset.tone`；④ 只读 AST 检查覆盖 `entrypoints/**`、`src/**`、`public/**`；⑤ 权限严格等于 `["bookmarks", "favicon", "storage"]`。
- **M2 书签快照、多根与同步状态机**：迭代 DFS、多根消歧、分组视图、双序号状态机、隐藏恢复、活动感知导入看门狗、Favicon 与严格白名单 URL 策略。
  - **M2 硬性断言**：深树、多根、纯文件夹目录、空标题、导入开始后无新增、45s+ 持续导入中并发删改、连续读取失败不忙循环。
- **M3 桌面高审美 UI 与无障碍**：还原 `docs/prototype.html`（70px 网格 / 46px 列表、暖纸白与炭黑深色、侧栏折叠 `inert`、面包屑、hover 复制按钮、延迟 Tooltip、空/错态）。
  - **M3 硬性断言**：720px 半屏展开与折叠态均 ≥ 2 列且工具栏无裁切；200% 缩放无横向溢出；超长目录名不挤压搜索框；折叠/切目录/收起侧栏焦点精准恢复；列表首尾行焦点轮廓完整可见。
- **M4 本地智能搜索引擎**：Tier 0/1 渐进索引、懒加载 `pinyin-pro`（标题 + 目录名）、`Intl.Segmenter` 字素高亮、范围切换、P0 别名表、预分词有界 OSA 容错、原生 `<dialog>` + IME 完整防护。
  - **M4 硬性断言**：端口独立检索（`8080`/`9090`）；目录拼音（`gongsi`）；`cf` 别名首位不被中段拼音抢占；别名严格域名后缀边界；前 50 条禁用时第 51 条可达；范围切换使旧查询失效。
- **M5 质量、兼容与真机签核**：补齐单元/集成/E2E/性能/隐私/Anti-FOUC 回归，完成桌面真机 Chrome 134 与当前稳定版签核（macOS 真机；**Windows 自 v1.3 起降级为 CI 烟测 + 已知风险**；Linux 至少构建烟测）。
  - **M5 硬性断言**：真实中键、后台打开（原标签 active、目标在来源窗口、搜索态保留、单动作仅开一页）、来源窗口关闭异常、原生系统 IME、存储缓存缺失恢复、断网与图标失败回退。
- **M6 打包发布与回滚**：推送 `v*` tag 触发 `.github/workflows/release.yml`：校验 tag 与 `package.json` 及构建后 manifest 版本一致，**只构建一次**，对同一目录跑 manifest / 包体 / E2E（`--dir`），再由 `scripts/package-release.mjs` 打包（不使用会重新构建的 `wxt zip`）、解压逐文件比对 SHA256、拒绝测试文件 / `manifest.key` / source map，生成 `.zip.sha256` 与取自 `CHANGELOG.md` 的发布说明，最后在独立 job 中 `gh release create`。

### 5.3 E2E 基础设施约定
1. **无后台 Service Worker 的扩展 ID 获取**：测试构建在隔离临时路径加载无后台生产包，通过隔离路径哈希或独立测试驱动解析扩展 ID（严禁为测试添加后台 Service Worker，也严禁在发布 ZIP 保留测试 `manifest.key`）。
2. **网络守卫与预期导航分离**：静置、搜索、缺图、设置、同步全程开启 Playwright Context 级网络监控（并用已知本地探针验证监控器生效），零扩展主动外联；涉及点击打开书签的 E2E 用例使用**隔离本地回环服务器或 Playwright 路由替身**，避免与零外联守卫冲突。

### 5.4 禁止放行红线与自用回滚
- **禁止放行（任一触发即阻塞发布）**：存在任意书签写操作、存在扩展主动外联、危险协议或非白名单内页可执行、后台调用误改无关前景标签、地址栏焦点受损、缓存有效时暗色冷启白屏闪屏、丢根、组内乱序或文件夹分段顺序错误、数据不收敛、生产包残留测试 `manifest.key` 或写夹具。
- **安装与回滚**：自用阶段校验 SHA256 后解压至固定目录，在 `chrome://extensions` 开启开发者模式加载已解压目录；升级前保留上一版目录备份，异常时替换回旧目录并重新加载即可回滚。
