# Bookmark Native v1.3 详细开发方案

> 日期：2026-12-15 ｜ 状态：**r1，已按 GPT-6.3-Astra 审核意见修订，可以进入开发**（审核记录见 §7）
> 上游文档：`docs/DEV_SPEC.md`（v1.2 基线）、`docs/NEXT_PHASE_PLAN.md`（两轮可行性讨论定稿）
> 目标版本：`0.2.0`（里程碑 M5.0 → M6）

---

## 0. 决策基线

### 0.1 用户已拍板

| 决策 | 结论 |
|---|---|
| 打开方式 | **只用前台新标签页弹出**，不增加"在当前标签页打开"选项。中键 / `⌘(Ctrl)+点击` / `⌘(Ctrl)+Enter` 仍为后台新标签页 |
| 内部页白名单 | 在 `extensions` / `flags` / `inspect` 基础上新增 `chrome://bookmarks/`、`chrome://history/`、`chrome://downloads/`、`chrome://settings/`，**仅限精确根路径** |
| 默认首页目录 | 默认「上次目录」，同时提供「书签栏」和「固定目录」两种模式 |
| 拼音策略 | 首次打开搜索时加载 + 预取 + 页面内存缓存，不做持久缓存 |

### 0.2 不变红线（任一违反即阻塞发布）

1. 书签严格只读，生产代码不出现任何 `chrome.bookmarks` 写调用，AST 门禁照常运行。
2. 权限集合严格等于 `["bookmarks", "favicon", "storage"]`，不新增 `tabs` 等任何权限，也不加后台 Service Worker。
3. 生产 CSP 不放宽，零主动外联。
4. 首页保持原生顺序，不做访问频率排序。
5. 白名单只做精确匹配，导航时只使用代码常量（或受控构造的 URL），从不透传书签里的原始字符串。

### 0.3 本版本删除或暂缓的条目

删除：拼音持久缓存、Favicon 默认图标像素识别、App.tsx 行数硬门禁、"当前标签页打开"选项、首页模式的 `localStorage` 首帧缓存（审核 Q1）。
暂缓（等实测结果）：`useDeferredValue`、基础索引完全异步化、放宽 OSA 触发阈值、从任意焦点接管中文输入法、10k 规模专项优化。
推迟到 backlog（审核 Q10，P2）：S4 按目标加锁、S6 内部页专属图标、S7 内部页中文别名、复杂的跨组键盘导航。

### 0.4 v0.2.0 范围分级

| 级别 | 条目 | 发布规则 |
|---|---|---|
| **P0** | 基准与语料、索引去重、App 拆分、贯穿项 C、拼音按需、宽屏、4 个白名单页、目录失效保护、三种首页模式、目录级管理器入口、英文段首、目录搜索、只读/安全/发布验证 | 全部完成才能发 0.2.0 |
| **P1** | 展开/折叠持久化、打字即搜（可关闭）、主机词容错、全拼首字母混输、网格方向键 | 尽量进 0.2.0；未完成的顺延到 0.2.x，不阻塞发布 |
| **P2** | S4、S6、S7、跨组键盘导航细化 | 不进 0.2.0 |

P1 内部的推迟顺序（时间不够时从前往后砍）：3.3 混输 → 2.4A 方向键 → 3.2 主机容错 → 展开/折叠持久化。

---

## 1. 里程碑总览（按审核建议重排）

| 顺序 | 里程碑 | 内容 | 级别 | 规模 |
|---|---|---|---|---|
| 1 | **M5.0 基线** | M5.0-0 `verify` 改名 → M5.0-1 基准 → M5.0-2 语料 | P0 | M |
| 2 | **M5.1 快速性能** | M5.1-1 索引拆分 → M5.1-2 快照复用（A/B 决定是否实施） | P0 | S |
| 3 | **M5.2 工程与性能** | M5.2-1 App 拆分 → M5.2-2 注释清理 → **贯穿项 C（提前到拼音之前）** → M5.2-3 拼音按需 → M5.2-4 渲染优化（M5.2-6 设置 store 去样板化为可选，不是硬前置） | P0 | L |
| 4 | **M5.3 体验** | M5.3-3 白名单 + M5.3-1 宽屏 → **M5.3-0 目录失效保护** → M5.3-2 首页记忆 / 偏好 → M5.3-4 管理器入口 | P0（展开/折叠持久化为 P1） | L |
| 5 | **M5.4 搜索与键盘** | M5.4-1 段首 → M5.4-2 目录搜索（P0）→ M5.4-3 混输 → M5.4-4 主机容错 → M5.4-6 打字即搜 → M5.4-5 方向键 → S9 帮助（P1） | P0 + P1 | L |
| 6 | **M6 验证与发布** | 复测、真机签核、发布流程、文档升级到 v1.3、版本号 0.2.0 | P0 | M |

规模：S ≈ 半天以内，M ≈ 1–2 天，L ≈ 3 天以上（个人节奏估算，仅供排序参考）。

**里程碑门槛（统一口径，审核 M10）**
- `pnpm verify` 全绿。改名在 M5.0-0 完成，之后所有门槛都用新名字。
- **性能回退**：同一台机器、同一口径下，与 M5.0 基线相比 P95 回退 ≤ 10%。超过时先复测 3 轮取中位数；如果仍然超标，必须在提交说明中写明原因并得到确认，否则不能进入下一个里程碑。
- **CI 告警**是另一套口径：只看 DEV_SPEC §5.1 的绝对预算，超出 20% 时输出 warning，不阻塞流水线（CI 机器噪声大，不适合做相对回退判定）。

---

## 2. 本方案新增的补充项（相对 NEXT_PHASE_PLAN）

| 编号 | 补充项 | 理由 | 所在里程碑 |
|---|---|---|---|
| S1 | 白名单扩展的完整落地，包括类型、索引、帮助文案、E2E 夹具替换 | 用户已拍板 | M5.3 |
| S2 | 偏好入口 UI：外观菜单改为「外观与偏好」，增加首页设置；H1 旁增加「设为首页」 | 2.1 需要一个设置入口 | M5.3 |
| S3 | 导航状态（上次目录、展开、折叠）与设置分开存储：存 `localStorage` 的**独立键**，同步读取，按事件写入（不整包、不在 pagehide 时保存） | 消除启动竞态；避免跨标签整包覆盖；规避设置 store 只能用严格相等比较、无法处理数组的问题 | M5.3 |
| S4 | ~~全局导航锁改成按目标加锁~~ **推迟（P2）** | 现在快速连按 `⌘↵` 后台打开多个不同结果时，后面几次会被"导航进行中"挡掉 | backlog |
| S5 | 设置 store 去样板化：各种 gen 记录改为由 `STORAGE_KEYS` 生成 | 新增设置键时只需改一处；**可选，不是 M5.3 的硬前置** | M5.2（可选） |
| S6 | ~~白名单内部页显示本地专属图标~~ **推迟（P2）** | 实施时要同步改 `m1-extension.mjs:527–552` 的 Monogram 断言 | backlog |
| S7 | ~~白名单内部页的中文别名~~ **推迟（P2）** | 输入中文也能搜到内部页书签 | backlog |
| S11 | **目录失效保护**：删除子树时把后代目录 ID 也标记为失效，并在所有目录入口统一复核 | 审核 M05 发现的独立正确性缺陷 | M5.3 |
| S12 | **打字即搜可关闭**：偏好菜单中提供开关 | WCAG 2.1.4（单字符快捷键必须能关闭或重映射） | M5.4 |
| S8 | 文档、版本与仓库整理：DEV_SPEC 升级到 v1.3、README、CHANGELOG、`0.2.0`、把未跟踪的需求 PDF 纳入版本管理 | 发布前必须完成 | M6 |
| S9 | 帮助弹窗同步更新：方向键、打字即搜、目录搜索、白名单 | 已有交互要讲清楚 | M5.4 |
| S10 | 真机签核清单：Chrome 134 与当前稳定版，**macOS、Windows 必测**，Linux 保留 CI 烟测 | DEV_SPEC v1.2 M5 要求 | M6 |

---

## 3. 逐项详细设计

每个条目都按「目标 → 改动文件 → 设计 → 边界情况 → 测试 → 验收」组织。

---

### M5.0-0　`verify` 改名（审核 M10）

- `package.json`：新增 `verify`，内容与现在的 `verify:m1` 相同；`verify:m1` 保留为别名，指向 `pnpm verify`，M6 时删除。
- README、DEV_SPEC 中的命令同步修改。
- 验收：`pnpm verify` 与原来的 `verify:m1` 执行同一组步骤，全部通过。

---

### M5.0-1　性能基准（4.4）

**目标**：在任何优化之前先建立可复现的基线，后续每项性能改动都拿它做对比。

**改动文件**
- 新增 `tests/perf/bench.mjs`、`tests/perf/datasets.mjs`、`tests/perf/report.mjs`
- 新增 `tests/fixtures/perf/`（数据集生成器，与生产依赖图完全隔离）
- `package.json` 新增 `bench`、`bench:ci` 两个脚本
- 生产代码增加少量 `performance.mark` / `measure`，名称统一用 `bn:` 前缀（见下文）

**插桩点（生产代码，零网络、零存储）**

| measure | 位置 |
|---|---|
| `bn:tree-api` | `readTree()` 中 `chrome.bookmarks.getTree` 调用本身 |
| `bn:tree-post` | `getTree` 返回后的处理（含克隆 / 规范化），与 API 耗时分开 |
| `bn:snapshot-build` | `buildBookmarkSnapshot` 前后 |
| `bn:index-base` | `buildBaseSearchIndex` 前后 |
| `bn:index-phonetic` | `enrichSearchIndexWithPhonetics` 前后 |
| `bn:pinyin-load` | `loadPinyinModule` 的 import 开始与 resolve |

插桩约束（审核 Q2）：
- 每次 `measure` 之后立即 `clearMarks` 对应的起止 mark，不长期留存。
- 生产代码**不维护计数器**。「基础索引构建次数」由测试侧统计 `bn:index-base` measure 的条目数。
- 为了不让常驻页面无限累积 entry，每类 measure 最多保留最近 50 条；超出时 `clearMeasures(name)` 后重新开始（基准只关心启动和首次搜索）。
- 「首张卡片可交互」**不**在生产代码里打点，由基准脚本在页面外判定（见下）。

**数据集（审核 M02：分成两类）**

| 类别 | 名称 | 规模 | 特征 | 运行方式 |
|---|---|---|---|---|
| 真实浏览器 | `real100` | 100 | 仿真分组：书签栏 6 个一级目录、2 层子目录、中英混合标题、10% 含端口 | 扩展页面中用 `chrome.bookmarks.create` 灌入（只存在于测试上下文） |
| 真实浏览器 | `flat100` | 100 | 全部放在同一目录（卡片渲染压力） | 同上 |
| 真实浏览器 | `mixed1k` | 1,000 | 中英混合、多层级 | 同上 |
| 真实浏览器 | `deep10k` | 10,000 | 分层结构（只做压力观察，不进 CI） | 同上 |
| 合成领域模型 | `edge` | 约 60 | 多根、`syncing`、受管（`unmodifiable`）、同名目录、重复域名 / 端口 / URL、空目录、无标题、禁用协议 | 直接构造 `BookmarkTreeNode[]`，在 Node 中喂给 `buildBookmarkSnapshot` 和索引构建（API 造不出多根和受管结构） |

真实浏览器数据集每个只建一次 persistent profile，采样时复用同一个 `user-data-dir`。

**中文首查夹具**（审核 M01）：`xhs` 会被别名直接命中，不能用来测拼音。基准和 E2E 统一新增一个**不在 `aliases.ts` 中**的中文书签，例如「青藤笔记」，查询用 `qtbj`（首字母）和 `qingteng`（全拼）。建夹具时断言该标题与查询都不在别名表中。

**冷 / 暖启动定义**
- **冷启动**：每次采样都新启动浏览器进程（复用已灌好数据的 profile），第一次打开 `chrome://newtab/`。
- **暖启动**：同一浏览器进程中，第 2 次及以后新开 newtab（模块与 HTTP 缓存都是热的）。

**采集指标与方法**

| 指标 | 方法 |
|---|---|
| 首张真实卡片可交互（冷 / 暖） | 导航开始 → 同时满足：`appReady` 已出现；存在第一张真实书签卡片；用 `elementFromPoint` 命中该卡片且没有 `aria-disabled`。满足后再等**双帧**（两次 `requestAnimationFrame`）记时 |
| 首次打开搜索到可输入 | 按 `/` → `#q` 获得焦点后双帧 |
| 首次拼音查询出正确结果 | 打开搜索后输入 `qtbj` → 第一条为「青藤笔记」后双帧 |
| 输入到结果绘制（稳态） | `keydown` → 结果 DOM 更新后双帧 |
| 无变更切回页面 | 切到另一标签再切回 → 读取期间新增的 `bn:*` measure，以及 React commit 次数（Profiler 只在 bench 构建中开启） |
| 变更收敛 | 测试上下文改一条书签 → 页面上看到新标题 |
| GC 后 JS heap | CDP `HeapProfiler.collectGarbage` 后读 `Runtime.getHeapUsage`，分只浏览、搜索后两种情况；「多开 5 个标签页」按 isolate 去重后，报告**相对单标签页的增量** |
| 长任务 | `PerformanceObserver('longtask')` 计数 |
| 主动外联 | 复用 E2E 的网络守卫 |

**口径**：生产构建；报告里记录 Chrome 版本、OS、CPU、DPR、构建 hash；冷、暖启动分开；每项至少 30 次；P95 按最近秩计算；原始样本写入 `tests/perf/out/*.json`（加入 `.gitignore`）；同时输出 Markdown 摘要。

**CI**：`bench:ci` 只跑 `real100`、`mixed1k` 和合成 `edge`；只做绝对预算告警（见 §1 门槛）。`deep10k` 只在本地手动跑。

**验收**：在本机连续跑两次 `real100`，P95 差异 < 10%；产出 `docs/perf/baseline-2026-12.md`（只放摘要，不放原始数据）。

---

### M5.0-2　搜索相关性回归语料（新增 B）

**改动文件**：新增 `tests/unit/search-relevance.test.ts`、`tests/fixtures/search-corpus.ts`

**格式**

```ts
interface RelevanceCase {
  query: string;
  scope?: 'all' | 'current';
  expectTop1?: string;          // 书签标题（目录结果用 'folder:<名称>'）
  expectTop3?: string[];        // 无序包含
  mustNotContain?: string[];
  highlight?: { field: 'title' | 'host' | 'path'; text: string };
  allowFuzzy?: boolean;         // 默认 false：结果中出现 fuzzy 即失败
  status: 'current' | 'target'; // target 只用于「当前代码确实失败」的用例，以 test.fails 运行
  feature?: '3.1' | '3.2' | '3.3' | '3.4';
}
```

**定性规则（审核 M08）**
1. 夹具建好后，先用当前代码把每条用例实际跑一遍，**以实际结果标 `current` / `target`**，不凭印象标。
2. 每个 `target` 用例必须带一个**竞争夹具**，证明是新规则改变了结果，而不是原本就能命中。例如 3.1 用「WireGuard Tools」与「Vanguard 基金」竞争 `guard`：现在两者都是标题包含 82 分，实施段首后 WireGuard 应以 89 分排第一。
3. 不用被别名命中的查询（`xhs`、`gh`、`cf` 等）来证明拼音或段首能力；它们只作为「别名优先级不变」的回归用例。

**已知的重新定性**

| 查询 | 原标注 | 修正 | 原因 |
|---|---|---|---|
| `nodsek` | target | **current** | 现有 OSA 已经能命中（`search.test.ts:227–236`） |
| `githbu` | target | 跑一遍再定；大概率是 current | 标题词 OSA 已覆盖；3.2 的 target 应换成**只出现在主机名里**的拼错，如 `tencnet` → 腾讯云（标题是中文，host 是 `cloud.tencent.com`） |
| `dash`、`trans` | target（3.1） | 换夹具 | `dash` 现在已是标题包含；`trans` 对应的「Google 翻译」标题里没有英文段，改测主机名不属于 3.1。3.1 统一用带竞争夹具的 `guard`、`seek` |
| `xiaohongs`、`gongs` | target（3.3） | **current** | 全拼只要求起点在音节边界、末尾允许前缀，现在就能命中，不能证明混输 |
| `xhs` | 拼音用例 | 别名回归用例 | 被别名命中 |

**初始用例（至少）**：`cf`、`gh`、`gpt`、`ns`、`v2`、`ip`、`8080`、`:9090`、`gongsi`、`vps ip`、`xhs`、`tengxun`、`b站`、`nodsek`、`qtbj`、`qingteng`；target：`guard`、`seek`（3.1）、`vps` 目录（3.4）、`xiaohs`、`xhshu`、`txyun`、`tengxy`（3.3）、`tencnet`（3.2）。

**规则**：调整任何评分档位的 PR，都必须让语料全部通过；`target` 用例实现后改为 `current`。

---

### M5.1-1　基础索引去重（新增 A）

**问题**：`App.tsx:407–412` 用同一个 `useMemo` 同时依赖快照和 `pinyinFn`。拼音一就绪，就会把基础索引整个重建一遍。

**改动**：`App.tsx`（拆分后移到 `useSearchIndex`）

```ts
const baseIndex = useMemo(() => (snap ? buildBaseSearchIndex(snap) : null), [snap]);
const searchIndex = useMemo(
  () => (baseIndex && snap && pinyinFn ? enrichSearchIndexWithPhonetics(baseIndex, snap, pinyinFn) : baseIndex),
  [baseIndex, snap, pinyinFn],
);
```

**内存说明**：拆成两个 `useMemo` 后，拼音就绪时会同时持有基础索引和增强索引。实施时确认 `enrichSearchIndexWithPhonetics` 复用基础索引里的不变字段（浅拷贝条目、共享 `NormalizedText`），不做深拷贝；基准中对比「搜索后 heap」不应明显上升。

**测试**：单测用计数 spy 验证「快照不变、拼音就绪」时 `buildBaseSearchIndex` 只被调用 1 次；基准中冷启动后 `bn:index-base` measure 只出现 1 条。

**验收**：搜索语料全部通过；冷启动基础索引构建次数 = 1。

---

### M5.1-2　快照复用（1.1，按基准决定）

**判定（审核 Q3：阈值只用来决定"要不要调查"，是否实施看 A/B）**

1. 完成 M5.1-1 后重新跑基准。满足以下任一条件就进入调查：`real100` 无变更切回页面 P95 ≥ 16 ms；`mixed1k` P95 ≥ 50 ms；切回时出现长任务（> 50 ms）。
2. 调查时在分支上做出实现，与主干跑同口径 A/B（各 30 次）。只有切回耗时 P95 改善 ≥ 20%，并且其他指标没有回退，才合入。
3. 都不满足时，记录结论后跳过，**不改动协调器**。

**实施方案（满足条件时）**

- `src/domain/treeEquality.ts`：新增 `isNativeTreeEqual(a, b): boolean`，用显式栈迭代比较，发现差异立即返回。逐节点比较 `id`、`parentId`、`title`、`url`、`index`、`folderType`、`syncing`、`unmodifiable`、`children.length`，并按顺序比较子节点。
- `coordinator.ts`：保存 `lastRawTree`。生命周期：只在一次读取**通过全部校验并成功提交**后更新；读取失败、被作废的读取都不更新；`dispose` 时清空。在 `executeRead` 通过生命周期和 `invalidateSeq` 校验之后：
  - 如果内容相等，**复用 `snapshot` 和 `committedRevision`**，其余成功收尾逻辑全部照常执行：`phase`、`errorMessage`、`refreshError`、`consecutiveFailures`、清理 `invalidatedBySeq`、导入相关的 flush 判断。
  - 收尾后再判断：如果对外状态（`snapshot` 引用、`refreshError`、`invalidatedIds` 内容、导入状态、`isRefreshing`）和上一次 emit 完全一致，就跳过这次 emit；但读取开始时那次 `isRefreshing: true` 的 emit 必须有一次对应的 `false`。
- 不使用 `JSON.stringify`，也不使用哈希。

**测试（`coordinator.test.ts` 新增）**
1. 相同的树连续读取两次 → 快照引用不变，revision 不变。
2. A→B→A：URL 先改后改回 → `invalidatedIds` 被清空，书签可以点击。
3. 只有 `syncing` 变化 → 生成新快照（来源标签变化）。
4. 刷新失败后再次读到相同内容 → `refreshError` 被清空。
5. 子节点顺序变化 → 生成新快照。

---

### M5.2-1　App.tsx 拆分（4.1）

**原则**：纯搬迁、不改行为；每个 hook 或组件单独一个提交，每次提交都跑完整 `verify`。

**目标结构**

```text
src/hooks/
  useSettings.ts          # 设置水合、乐观更新、主题/背景应用、systemTone、首帧 tone
  useBookmarkSync.ts      # 协调器订阅、liveSyncRef 同步镜像
  useFolderNavigation.ts  # activeFolderId、删除回退、展开链、启动目录解析（M5.3 扩展）、焦点意图
  useSearchIndex.ts       # 基础索引、拼音加载/预取/增强、PhoneticsStatus
  useBookmarkActions.ts   # verifyBookmarkLive、内部页导航、复制、书签管理器入口（M5.3）
  useGlobalShortcuts.ts   # / [ ? Esc，以及 M5.4 的打字即搜
src/ui/
  Toolbar.tsx  ThemeMenu.tsx（M5.3 改名为 PreferencesMenu）  FolderView.tsx  FolderSection.tsx
  Toast.tsx（ToastProvider + useToast）  Tooltip.tsx（TooltipLayer，事件委托）
```

**必须保护的时序（每一项都要有对应测试或 E2E 断言兜底）**
- `liveSyncRef` 在 `setSyncStatus` 之前同步更新。
- `verifyBeforeCreate` 在 `tabs.getCurrent` 前后各执行一次。
- 主题在 hydration 为 `pending` 时不覆盖首帧 tone；`confirmed` 与 `optimistic` 分离。
- 搜索 session 隔离（`sessionIdRef`）。
- 焦点恢复：折叠、切目录、收起侧栏、删除回退。
- StrictMode 下双重挂载能完整清理。

**状态归属**：toast 和 tooltip 的状态放在各自的 Provider / Layer 里，App 只拿到稳定的 `showToast` 引用，弹 toast 时不触发 App 重渲染。

**验收**：E2E 与单测全部通过；生产包体变化 < 1 KB gzip；React Profiler 中弹出 toast 时，`FolderView` 没有重渲染。不设行数硬门禁，参考目标约 300 行。

---

### M5.2-2　评审编号注释清理（4.2）

- 纯编号（如 `// R2-B3:`）：删除编号，保留后面的说明。
- 解释时序或 Chrome 行为的注释：改写成说明"为什么"的一句话。
- 跨模块决策：写入新建的 `docs/decisions.md`，ADR 格式（背景 / 决策 / 后果），预计 8–12 条，例如双序号同步、首帧主题缓存单向写、IME 35 ms 冷却、白名单只用常量导航、搜索 session 隔离等。
- E2E 断言消息里的编号一并替换成描述性文字。
- **验收**（审核意见：原来的零命中要求过严）：用 `grep -rEn "\b(R[0-9]-)?[BSN][0-9]+(\.[0-9])?\b" src entrypoints tests` 列出候选，逐条人工复核；合法命中（如 `S1`、`B2` 这类业务名、十六进制、CSS 值）记入脚本的排除表。不做 CI 硬门禁。

---

### M5.2-3　拼音按需加载（1.2 修订版）

**前置**：贯穿项 C 已完成（审核建议把 C 提前到拼音之前，pending 逻辑要复用它的会话与代次校验）。

**改动文件**：`useSearchIndex.ts`、`src/search/phonetics.ts`、`SearchDialog.tsx`、`Toolbar.tsx`、`useGlobalShortcuts.ts`、E2E

**加载时机**
1. 移除首屏后在 idle 时自动预热的逻辑（App.tsx 当前 308–377 行）。
2. **预取**：按下 `/`（keydown 阶段）、搜索入口按钮 `pointerenter` 或 `focus` 时调用 `loadPinyinModule()`。
3. 打开搜索时，如果还没加载，立即加载。
4. 快照中没有任何汉字时，完全跳过加载，`phoneticsStatus = 'not-needed'`。判断时**排除系统根容器的标题**（中文 Chrome 中「书签栏」「其他书签」本身就是中文，否则永远判为需要），只看用户书签标题和用户目录名。

**短语缓存**（`phonetics.ts`）
- 模块级 `Map<string, readonly string[]>`：键为连续汉字短语，值为拼音音节数组；生命周期与页面相同。
- `buildPhoneticField` 优先查缓存，未命中再调用 `pinyinFn`。
- 保持按整句转换，不拆成单字（保证「银行」「重庆」这类多音字读音正确）。
- 上限 5,000 条，超过后按插入顺序淘汰（百条规模不会触发）。

**拼音未就绪时按 Enter（审核 Q4 修订：取消自动提交）**

原方案的「300 ms 内就绪就自动打开新首选」被取消。改为最简单、最安全的规则：**拼音未就绪时，任何结果都不会被自动打开；拼音就绪后由用户再确认一次。** 这样不需要计时器，也不需要记录修饰键和经过时间。

| 条件 | 行为 |
|---|---|
| 拼音已就绪、不需要，或加载失败 | 照常打开当前选中项（失败时状态栏提示「拼音不可用，仅支持基础搜索」） |
| 当前选中项是**用户主动选择**的（方向键、鼠标） | 立即打开 |
| 单词查询，且 Tier0 首选得分 ≥ 86（别名、缩写、标题 / URL / 主机的精确或前缀） | 立即打开（如 `gh`、`cf`、`github`） |
| 其他情况，且查询的**每个词**都是纯 ASCII 字母、长度 ≥ 2（含多词，如 `vps xhs`） | 进入 pending：不打开，状态栏显示「拼音索引加载中…」 |
| 同上，但 Tier0 **没有任何结果**（`selectedId` 为空） | 同样进入 pending。现在 `SearchDialog.tsx:392` 在无 `selectedId` 时直接 return，要先判断 pending |
| pending 中拼音就绪 | 重新计算结果，自动选中新首选，状态栏改为「拼音已就绪，按 Enter 打开」；**不自动打开** |
| pending 中再按 Enter（拼音仍未就绪） | 打开当前 Tier0 选中项（没有则无操作） |

pending 的取消条件（任一发生即清除 pending 状态）：查询或范围变化、方向键、鼠标点击结果、IME 开始组合、面板关闭、快照 revision 变化、页面隐藏、拼音加载失败。

**选中保留修正**：`preferredSelectedIdRef` 新增 `source: 'auto' | 'user'`。Tier 1 就绪或快照刷新时：
- `source === 'user'`：沿用现有逻辑，保留选中；
- `source === 'auto'`：重新选第一个可打开的结果。

**E2E 调整（审核 M03：按场景分别验收，不再写「始终不加载」）**

| 场景 | 预期 |
|---|---|
| 冷启动后不做任何交互，等待 5 s | 拼音 chunk **不加载** |
| 鼠标悬停或 Tab 聚焦搜索按钮 | 允许开始加载（预取） |
| 按 `/` | 开始加载 |
| 拦截 chunk 使其延迟，输入 `qtbj` 立即按 Enter | 不创建新标签页；chunk 放行后首选变为「青藤笔记」，状态栏提示再按 Enter；再按 Enter 打开「青藤笔记」 |
| 输入 `gh` 立即按 Enter（拼音未就绪） | 立即打开 GitHub |

原 m1-extension.mjs 约 1111–1186 行「未打开搜索时最终完成预热」的断言删除；「不早于 FCP」的断言保留。

---

### M5.2-4　渲染优化（1.4）

- `BookmarkCard`：使用 `memo`，默认浅比较，**不写**自定义比较器。`onInternalNavigate`、`onCopyUrl` 保证引用稳定；`fallbackPath` 在 `FolderSection` 里用 `useMemo` 预先算好。
- `Sidebar`：`RootTreeList` 使用 `memo`，`flattenRootBranch` 只在 `snapshot`、`expandedIds` 变化时重新计算。
- `invalidatedIds`：协调器用模块级冻结单例表示空集合；集合内容不变时复用上一次的引用（比较 size 和成员）。
- `useDeferredValue`：不做。

**验收**：hover 卡片、弹 toast 时，Profiler 中 `BookmarkCard` 的 commit 次数为 0。

---

### M5.2-5　导航锁改为按目标加锁（S4）——**推迟到 backlog（P2）**

> 以下保留设计备查。审核补充：真要做时，只允许**后台打开、且目标不同**的请求并发；前台打开仍然全局互斥。

**现状**：`navigation.ts` 的模块级 `navigationInFlight` 是全局锁。

**改动**：改成 `const inFlightTargets = new Set<string>()`，键为 `bookmarkId ?? safeHref`。同一目标在打开过程中被重复触发时，返回「已在打开中」；不同目标可以并发打开。长按回车已经被 `ev.repeat` 过滤。

**测试**：`navigation.test.ts` 新增「两个不同目标并发 → 都被创建」「同一目标并发 → 只创建一次」。

---

### M5.2-6　设置 store 去样板化（S5）

- `uiGen`、`confirmedGen`、`inFlightLocalWrites` 改为由 `STORAGE_KEYS` 通过 `Object.fromEntries` 生成。
- `sanitizeSettings` 改成按字段配置的 validator 表。
- `init` 和 `get` 合并逻辑里逐键展开的部分改为循环。
- 行为保持不变，`settings.test.ts` 全部通过即可。
- **可选**，不是 M5.3 的硬前置（审核 S 类意见）：首页两个键的成组写入可以在现有 store 上加一个 `setMany` 完成。时间不够时跳过。

---

### M5.3-1　宽屏 5–6 列（2.3）

**改动文件**：`styles.css`

```css
main, .toolbar { max-width: 1760px; }            /* 原 1480px */
@container (min-width: 1360px) { .grid { grid-template-columns: repeat(5, minmax(0, 1fr)); } }
@container (min-width: 1640px) { .grid { grid-template-columns: repeat(6, minmax(0, 1fr)); } }
```

现有的 1120 / 780 / 430 降级断点保持不变；新加的放在它们之前，确保层叠顺序正确。

**E2E 新增**：断点边界按**容器实际宽度**测，不按窗口宽度（侧栏展开 / 折叠、滚动条都会让两者不同）。测试先读取 `.grid` 所在容器的 `getBoundingClientRect().width`，再调整视口，使容器宽度分别落在 1359 / 1360、1639 / 1640，断言 4 / 5 / 6 列；另外在常见窗口宽 1600、1920（侧栏展开、折叠各一次）下记录列数；200% 缩放下没有横向溢出；长中文标题、端口、徽章不与复制按钮重叠。

**文档**：DEV_SPEC §0「视觉与卡片密度」、§2.2 的「桌面宽屏 4 列」改为「4–6 列（按容器宽度）」。

---

### M5.3-0　目录失效保护（S11，审核 M05，独立正确性修复）

**问题**：`bookmarks.readonly.ts` 的 `extractRemovedLinkIds` 在删除子树时只收集链接 ID，后代目录 ID 没有进入 `invalidatedIds`。在新快照到达前的防抖窗口里，已删除的子目录仍可能被导航、在管理器中打开或设为首页。

**改动**
- `extractRemovedLinkIds` 改为 `extractRemovedIds`，返回 `{ linkIds, folderIds }`，同样是显式栈迭代；被删除的根节点本身如果是目录，也计入 `folderIds`。
- 协调器 `markRemovedInvalidated` 把两类 ID 都写入 `invalidatedBySeq`。`invalidatedIds` 的语义从「失效链接」扩为「失效节点」，消费方按需判断。
- 新增统一的 `isFolderLive(id)`：存在于 `liveSyncRef` 的快照、`kind === 'folder'`、不在 `invalidatedIds` 中。以下入口在执行前统一调用它：
  1. 侧栏 / 面包屑 / 子目录芯片导航；
  2. 目录搜索结果激活（M5.4-2）；
  3. 「在书签管理器中打开」（M5.3-4）；
  4. 「设为首页」与启动时解析固定目录（M5.3-2）。
- 复核失败：不执行，toast 提示「该目录已被删除或移动，正在刷新」。

**测试**：单测覆盖嵌套删除（目录 → 子目录 → 链接）后三层 ID 都失效；空目录被删除；`removeInfo.node` 缺失时退回现有的「整体待刷新」逻辑。E2E：在测试上下文删除一个含子目录的目录后立即点击该子目录芯片 → 不导航、出现提示。

---

### M5.3-2　首页目录记忆（2.1 + S2 + S3）

#### 数据存放（审核 Q1 修订）

| 数据 | 存放位置 | 写入时机 |
|---|---|---|
| `homeFolderMode: 'last' \| 'bookmarks-bar' \| 'fixed'` | `chrome.storage.local`（设置 store） | 用户在偏好菜单中修改时，与 `homeFolderId` **成组写入** |
| `homeFolderId: string` | 同上 | 同上 |
| `bn_last_folder` | `localStorage`，独立键 | 用户**主动导航**后立即写入 |
| `bn_expanded`（P1） | `localStorage`，独立键，JSON 数组 | 只在用户展开 / 收起侧栏目录时写 |
| `bn_collapsed`（P1） | `localStorage`，独立键，JSON 数组 | 只在用户折叠 / 展开分组时写 |

与上一版相比的变化：
- **取消整包 `bn_nav_state`**：整包写入会让 A 页把 B 页刚写的其他字段覆盖掉。拆成独立键后，每个键都只在自己的事件发生时写，跨标签是「同一个键后写者胜」，不会误伤其他字段。
- **不在 `pagehide` 时整体保存**，也不做 300 ms 防抖：这些事件频率很低，直接写即可。
- **取消 `bn_home_cache` 首帧缓存**：首页模式只有 `storage.local` 一个来源，避免两份数据不一致。启动时与书签树**并行读取**，读取很快（本地存储，个位数毫秒），由启动解析做有界等待（见下）。
- `localStorage` 中的数据不写入 `chrome.storage.local`，这是有意的偏离，会记录到 `decisions.md`：它们是可丢失的界面状态，丢了只会退回书签栏。

写入规则：
- `bn_last_folder`：只在用户主动导航时写（侧栏、面包屑、目录标题、子目录芯片、目录搜索结果）。删除回退、启动解析都不写。
- `bn_expanded` / `bn_collapsed`：写入前规范化——去重、排序、清理当前快照中已不存在的 ID，每个数组最多 500 条。
- 所有 `localStorage` 读写都包在 `try/catch` 中，失败时静默退回默认值。

#### 首页模式写入（审核 M06）

- `homeFolderMode` 和 `homeFolderId` 用一次 `storage.local.set({ homeFolderMode, homeFolderId })` 成组提交，乐观更新与确认也按组处理：两个键都确认后才算成功。
- 只有确认成功后才弹「已将「xxx」设为新标签页首页」；写入失败时回滚 UI，并提示「保存失败，请重试」。
- `last` 和 `bookmarks-bar` 模式下 `homeFolderId` 保留原值（方便切回固定目录时沿用），但不参与解析。

#### 启动解析（`useFolderNavigation`，一次性）

```
t0：同步读取 bn_last_folder；并行发起「读书签树」和「读设置」
快照首次到达时：
  如果设置已经到达 → 立即解析
  否则 → 最多再等 150 ms；超时就先按 'last' 解析，并标记为「临时结果」
解析：
  mode = settings.homeFolderMode ?? 'last'
  目标 = mode==='last'  ? bn_last_folder
       : mode==='fixed' ? homeFolderId
       : null
  目标通过 isFolderLive → 使用目标；否则 → getDefaultRootId(snapshot)
  展开状态 = bn_expanded ∩ 现存目录 ∪ 目标的祖先链
  折叠状态 = bn_collapsed（保留现有 direct:/folder: 键格式）
设置在超时后才到达：
  只有在「用户尚未主动导航」且「结果与临时结果不同」时，才重新解析一次（降级路径，可能闪一次，记录到基准）
```

- 已打开的页面**不订阅** `localStorage` 的变化，也不因为其他标签页修改 `homeFolderMode` 而跳转目录；新的偏好只影响之后新开的标签页。
- 运行中当前目录被删除：沿用 `resolveActiveFolderId` 的祖先回退，不写 `bn_last_folder`。
- 固定目录已被删除：启动时退回书签栏；偏好菜单中「固定目录」一项显示失效状态「固定目录已不存在，新标签页将回退到书签栏」，并提供「改为当前目录」。

#### 偏好入口 UI（S2）

- 顶栏外观按钮的菜单改名为「外观与偏好」（组件改为 `PreferencesMenu`），在主题和背景色之下新增：
  - **新标签页首页**：三个单选项「上次浏览的目录」「书签栏」「固定目录：<目录名>」。
  - 选「固定目录」时，如果还没有设置 `homeFolderId`，就以当前目录作为固定目录。
  - **打字即搜**开关（S12，P1，随 M5.4-6 一起上线）。
- 菜单现在宽 176 px，放不下「固定目录：<长目录名>」。改为最小 176 px、最大 280 px，目录名单行省略并加 `title`。
- 当前目录 H1 右侧新增图标按钮「设为首页」。H1 目前有**三个渲染分支**（`App.tsx` 约 1018 / 1045 / 1089 行：空目录、有直属链接（可折叠）、只有子目录），先抽成一个 `FolderHeading` 组件，三个分支共用，按钮和「在书签管理器中打开」都放在这个组件里，避免漏掉某个分支。点击后成组写入 `fixed` 和当前目录 ID；如果当前目录已经是固定首页，按钮显示为选中态（`aria-pressed="true"`），再点一次恢复为 `last`。
- 菜单中三个首页选项使用 `role="radiogroup"`，支持方向键切换。

#### 测试

- 单测：启动解析纯函数 `resolveStartupFolder(snapshot, settings | null, lastFolderId, invalidatedIds)`，覆盖三种模式、目标已删除、目标在 `invalidatedIds` 中、书签栏不存在、没有任何根、设置未到达。
- 单测：数组规范化（去重、清理、上限）；`localStorage` 抛异常时的回退。
- 单测：成组写入——只确认一个键时不算成功；写入失败时回滚。
- E2E（D. 多标签回归）：
  1. 在 A 页进入「VPS」后新开 B 页 → B 显示「VPS」。
  2. A 页停在「VPS」时，在 B 页进入「AI」→ A 页**不跳转**；之后新开 C 页 → 显示「AI」。
  3. 删除「VPS」后新开标签页 → 回退到书签栏。
  4. 固定目录模式下，A 页把首页改成「书签栏」→ A、B 两页的当前目录都不变，新开的 C 页显示书签栏。
  5. 新标签页冷启动没有「先显示书签栏再跳转」的闪动：在首张卡片可交互时刻断言 H1 文本就是目标目录。
  6. （P1）A 页展开侧栏某目录、B 页折叠某分组 → 新开 C 页两者都恢复，互不覆盖。
  7. 固定目录被删除 → 新开标签页显示书签栏，偏好菜单显示失效状态。

---

### M5.3-3　内部页白名单扩展（S1，用户已拍板）

**改动文件**：`src/domain/types.ts`（第 45 行 `internal-allow` 分支的 `hostname` 联合类型）、`src/domain/urlPolicy.ts`（第 5 行 `InternalAllowSpec.hostname` 与 `ALLOWED_INTERNAL_EXACT`）、`src/search/engine.ts`（检查对 `hostname` 的类型假设）、`src/ui/HelpDialog.tsx`、`tests/unit/urlPolicy.test.ts`、E2E

**类型收敛**：`types.ts` 和 `urlPolicy.ts` 现在各写了一份 `'extensions' | 'flags' | 'inspect'`。本次改为在 `types.ts` 导出唯一的 `AllowedInternalHost`，`urlPolicy.ts` 引用它，避免两处不同步。

**类型**

```ts
export type AllowedInternalUrl =
  | 'chrome://extensions/' | 'chrome://flags/' | 'chrome://inspect/' | 'chrome://inspect/#…'(6 个，保持不变)
  | 'chrome://bookmarks/' | 'chrome://history/' | 'chrome://downloads/' | 'chrome://settings/';
export type AllowedInternalHost =
  'extensions' | 'flags' | 'inspect' | 'bookmarks' | 'history' | 'downloads' | 'settings';
```

**精确匹配表**：每个新页面加两条，即 `chrome://x` 和 `chrome://x/`，`hostLabel` 为 `chrome://x`。

**不放行（单测逐条断言为 `blocked`，且可以复制）**：
- `chrome://settings/passwords` 等子路径；
- `chrome://history/?q=x`、`chrome://bookmarks/?id=1`、`chrome://downloads/#x`；
- 大小写变体在通过 `toLowerCase` 精确匹配后仍然放行（与现有规则一致），但带 `@`、端口、点段的一律拒绝。
- 负向用例补充（审核 Q8）：`chrome://settings` 后跟空白或 `%2F`、`chrome://settings//`、`chrome://history/../flags`、`chrome-untrusted://settings/`、`edge://settings/`、`chrome://bookmarks-side-panel.top-chrome/`，全部为 `blocked`。
- 主机词容错（M5.4-4）只对 HTTP(S) 链接生效，内部页和禁用协议都不进入主机词索引。

> 说明：书签里保存的 `chrome://bookmarks/?id=123` 仍然按 blocked 处理。只有扩展自己构造的「在书签管理器中打开」入口（M5.3-4）才会带 `?id=`。

**E2E 夹具替换**：现有 E2E 用「无标题的 `chrome://settings/`」作为禁用 + 无标题 + 可复制的样本（约 363–403 行、645–672 行）。改用 `chrome://version/`（不在白名单中），变量名改为 `bBlockedUntitledId`，原有布局断言保持不变。另外新增四个白名单页面的左键（前台）和中键（后台）打开用例。

**帮助弹窗与 README**：白名单说明更新为七个页面。

**S6 内部页专属图标：推迟（P2）**。将来实施时注意 `m1-extension.mjs:527–552` 断言内部页卡片显示 Monogram、没有 `<img>`，要同步修改。

---

### M5.3-4　在书签管理器中打开（2.2 修订版）

**行为**

| 入口 | 传入的 ID | 文案 |
|---|---|---|
| 当前目录 H1 右侧按钮 | 当前目录 `id` | 「在书签管理器中打开」 |
| 一级分组标题，hover 或获得焦点时显示的按钮 | 该分组目录 `id` | 同上 |
| 搜索结果里的目录项（M5.4） | 目录 `id` | 不单独提供，回车已经是切换目录 |
| 受管目录（`unmodifiable === 'managed'`） | 同上 | 「在书签管理器中查看」 |

本版本**不**给单张卡片加管理器按钮，避免和复制按钮抢 hover 空间。卡片级入口放到 backlog（届时传 `parentId`）。

**实现（`navigation.ts`）**

```ts
type BookmarkManagerUrl = `chrome://bookmarks/?id=${string}` & { readonly __brand: 'BookmarkManagerUrl' };

export function buildBookmarkManagerUrl(snapshot: BookmarkSnapshot, folderId: string): BookmarkManagerUrl | null {
  if (!/^[0-9]{1,20}$/.test(folderId)) return null;        // 纯数字字符串，不转 Number
  const e = snapshot.byId.get(folderId);
  if (!e || e.kind !== 'folder') return null;              // 只接受当前快照中的目录
  return `chrome://bookmarks/?id=${folderId}` as BookmarkManagerUrl;
}

export async function openBookmarkManager(url: BookmarkManagerUrl | null, inBackground: boolean, verify?: () => NavigationResult)
// url 为 null 时打开常量 'chrome://bookmarks/'
```

- `navigateBookmark` 和 `openBookmarkManager` 共用内部的 `createTabFromCurrentWindow(url, active, verify)`，复用 `getCurrent` 校验、二次复核（贯穿项 C 的时刻 2）、现有导航锁和异常处理。
- `verify` 在 `tabs.create` 之前确认该目录仍在 `liveSyncRef` 的快照中。
- 中键、`⌘/Ctrl+点击` 在后台打开，与现有规则一致。

- 打开前还要通过 `isFolderLive`（M5.3-0），被删除的目录不会被打开。

**测试**：单测覆盖非数字 ID、不存在的 ID、链接 ID、根容器 `0`、已失效目录、正常目录。

E2E（审核意见：管理器 URL 断言不稳定）：Chrome 可能在页面加载后改写管理器的 URL（例如选中默认根时省略 `id`）。因此：
- 测试目录用**非根**的普通子目录，避免默认根被省略 `id`；
- 主断言放在**发起侧**：拦截 `chrome.tabs.create` 的参数（包一层记录后再调用原函数），断言 `url === 'chrome://bookmarks/?id=<id>'`、`active === true`；
- 新标签页只断言 `url` 以 `chrome://bookmarks/` 开头，并且来源页仍然保持打开；
- 「是否真的定位到目标目录」留给真机签核。

**真机签核**：在 Chrome 134 和当前稳定版上手动确认管理器确实定位到目标目录。

---

### M5.4-1　英文词首 / CamelCase 段首前缀（3.1）

**改动**：`engine.ts` 中的 `extractEnglishStructures`、`findBestDirectTokenMatch`

- 新增索引字段 `englishSegments: readonly { text: string; units: GraphemeRange[] }[]`，记录每个 CamelCase 或分隔符切出的段，**包括 2 字符的段**（如 `AI`、`IP`）。
- 匹配规则：
  - 不是标题开头的段，如果 `seg.text.startsWith(token)`：
    - `token.length >= 3` 得 **89** 分；
    - `token.length === 2` 得 **84** 分；
    - 单字符不参与。
  - 标题开头仍由现有的标题前缀（95 分）处理。
- 高亮范围取该段前 `token.length` 个单元。

**语料**（带竞争夹具，见 M5.0-2）：`guard` → 「WireGuard Tools」排在「Vanguard 基金」之前；`seek` → 「NodeSeek」排在标题中仅包含 seek 的竞争项之前；`cf` 仍然是 Cloudflare 排第一（别名 87 分 > 段首 84 分）。

---

### M5.4-2　目录搜索（3.4）

**数据结构**

```ts
interface IndexedFolder {
  folder: FolderEntry;
  labelNorm: NormalizedText;          // disambiguatedLabel
  pathStr: string;                    // 父路径，用于区分同名目录
  phonetic: PhoneticField | null;     // 复用 folderPhoneticsByLabel
}
SearchIndex += { folders: readonly IndexedFolder[] }   // 不包含隐藏根容器

// 审核 M07：不改 runBookmarkSearch 的返回类型（search.test.ts 大量直接访问 `.link`）
runBookmarkSearch(...)  → 现有书签结果，保持不变（含 50 条分页）
runFolderSearch(...)    → readonly FolderResult[]   // 独立集合，最多 5 条
composeSearchView(linkResults, folderResults) → { groups, flatOptions, defaultSelectedKey }  // 新增组合层，只在 UI 侧使用

interface FolderResult { folder: FolderEntry; score: number; wholeFolderExact: boolean; ranges: ...; pathStr: string }
```

- `pathStr` 由父目录的 `pathStr` 递推得到（建索引时按 DFS 顺序、父先于子），总体 O(N)；不要对每个目录重新拼完整祖先链（O(N²)）。
- **容错是否触发只看书签结果**：书签精确 AND 结果为空时才进入 OSA，目录结果的有无不影响。目录搜索本身不做容错。

**匹配**：只对目录名匹配。规则按「完全相等 100 / 前缀 95 / 包含 82 / 拼音首字母段首 85 / 全拼 76」计分。**v0.2.0 中只有书签标题支持混输**，目录名不支持（统一口径，审核意见）。多词查询时**所有词都必须命中目录名**；`vps ip` 这种跨目录名和标题的组合查询，仍然由书签结果处理。

`wholeFolderExact`（审核 Q5）：查询规范化后与目录名（`disambiguatedLabel` 去掉消歧后缀后的规范化文本）**整体相等**时为 true。单独用一个标记，不复用分数 100，避免以后调分时误伤。

**范围**：`scope === 'current'` 时只返回当前目录的**后代目录**，用祖先链判断（`getFolderChain` 中包含当前目录，且不是当前目录本身），**不能**用链接的 Euler 区间。

**展示**：空查询时不显示目录组；最多 5 条；目录组在结果列表顶部，带组标题「目录」；每条显示目录图标、目录名高亮，以及父路径。

**默认选中**

按顺序判断，命中即停：

| # | 条件 | 默认选中 |
|---|---|---|
| 1 | 用户主动选择过（`source = 'user'`），且该项仍在结果中且可激活 | 保留 |
| 2 | 有可打开的书签结果，也有 `wholeFolderExact` 的目录，且 `bestLink.score < 82` | 该目录 |
| 3 | 有可打开的书签结果 | `bestLink`（第一个可打开的书签） |
| 4 | 没有可打开的书签，有目录结果 | 第一个目录 |
| 5 | 都没有 | 不选中（拼音加载中时按 M5.2-3 进入 pending） |

`bestLink` 跳过禁用项；目录结果总是可激活（激活前仍要过 `isFolderLive`）。

**交互**

| 操作 | 目录项行为 |
|---|---|
| Enter / 点击 | 关闭面板 → `handleNavigateFolder(id)`（会写 `lastFolderId`）→ 焦点移到新目录 H1；设置 `suppressReturnFocus`，避免 `returnFocusRef` 把焦点抢回去 |
| `⌘/Ctrl+Enter`、中键 | 不响应，状态栏提示「目录不支持后台打开」 |
| ↑ / ↓ | 在目录组和书签组之间连续移动，跳过禁用项 |

- ARIA：`listbox` 中用两个 `role="group"`（分别加 `aria-label`）；选项 id 改为 `search-opt-f-<id>` 和 `search-opt-l-<id>`，避免 ID 冲突。
- 激活前复核：贯穿项 C 的全部检查 + `isFolderLive`。

**语料**：`vps` → 第一条是 VPS 目录；`gongsi` → 公司目录；`github` 同时存在同名目录和 GitHub 书签时，默认选中书签。

---

### M5.4-3　全拼与首字母混输（3.3）

**算法**（`phonetics.ts` 新增 `matchMixedPinyin(token, run)`）

- 在单个连续汉字段内，从任意音节边界开始做 DP。状态为 `(音节下标 i, token 位置 p, 方式标记 m)`，其中 `m` 是两位：是否已有音节按全拼消耗、是否已有音节按首字母消耗（审核 Q6：只记 `(i, p)` 会丢掉「是否真的混输」的信息，导致纯全拼也被判成混输，或者可达路径被错误剪掉）。每个音节可以消耗：
  - **首字母**：1 个字符，等于该音节首字母；
  - **完整音节**：整个音节字符串；
  - 仅**最后一个音节**允许匹配完整音节的前缀（长度 ≥ 2），支持边输入边出结果。
- 命中条件：
  - token 被完全消耗；
  - 覆盖 ≥ 2 个连续音节；
  - 至少有 1 个音节按「完整音节」（或末尾前缀 ≥ 2）消耗；
  - 至少有 1 个音节按「首字母」消耗。
- 纯全拼和纯首字母仍由现有规则处理，不重复命中。
- **调用位置**：混输检查必须放在「中段首字母」（74 分）的提前返回**之前**，否则像 `txyun` 这种输入会先被首字母规则拦截或返回较低分，混输永远走不到。
- 限制：token 长度 ≤ 32；**32 个音节的上限只作用于匹配窗口**（从起始音节开始最多向后看 32 个音节），不是限制整个汉字段的长度——长标题仍然可以在任意位置命中。复杂度 O(窗口音节数 × token 长度 × 4)。
- 分值 **75**（完整全拼 76，中段首字母 74）。高亮被消耗的音节所对应的汉字。
- 目录名混输放到 backlog。

**语料**：target 为 `xiaohs`、`xhshu`、`xhongshu` → 小红书；`txyun`、`tengxy` → 腾讯云。回归（current）：`xiaohongs`、`gongs`（纯全拼 + 末尾前缀，现在就能命中）、`xhs`（别名）、`tengxun`，结果不变。每条 target 先确认当前代码确实失败。

---

### M5.4-4　主机词容错（3.2 修订版）

- `IndexedLatinWord` 增加 `source: 'title' | 'host'`。
- 主机词来源：**只取 HTTP(S) 链接**的 `hostCore`，按 `.` 和 `-` 切分，长度 ≥ 3 且包含字母的部分；排除纯 TLD、常见二级后缀（`com`、`net`、`org`、`co` 等）、`www`、纯数字、IPv4、IPv6。
- 同一个词在标题和主机中都出现时只保留一份，`source` 优先取 `title`（高亮更直观）。
- `matchTokenFuzzy` 返回命中词的 `source`；`runBookmarkSearch` 按 `source` 把高亮写进 `titleRanges` 或 `hostRanges`（主机词的范围从 `hostLabelNorm` 映射）。
- 触发条件**不变**（精确 AND 结果为空才启用），每次最多一个词进入 OSA，长度 4–24。
- `SearchDialog`：近似结果的文案改为根据「结果中是否存在 fuzzy 项」判断，而不是只看第一条。

**语料**：`tencnet` → 腾讯云；`githbu` → GitHub；`8080` 不出现近似结果。

---

### M5.4-5　网格方向键导航（2.4A）

**键盘模型**

| 按键 | 行为 |
|---|---|
| Tab | 进入当前分组网格的「活动卡片」（roving：每个网格只有一个卡片 `tabIndex=0`）；再按 Tab 进入该卡片的复制按钮（只有活动卡片的复制按钮可被 Tab 聚焦，其他为 `-1`）；再按 Tab 离开网格 |
| ← / → | 同一网格内移动到前一张 / 后一张卡片（按 DOM 顺序，到行尾时换行） |
| Shift+Tab | 与 Tab 对称：从复制按钮回到活动卡片，再回到网格之前的焦点 |
| ↑ / ↓ | 移动 ±列数。最后一行不满时：从上一行按 ↓，如果正下方没有卡片，落到最后一张；本版本在网格边界**停住**，不跨到相邻分组（跨组导航推迟到 P2） |
| Home / End | 当前网格的第一张 / 最后一张 |
| Enter | 保持原生行为（链接为前台新标签页，内部页为按钮） |
| 列表模式 | 列数 = 1 |

- 列数在每次按键时读取 `getComputedStyle(grid).gridTemplateColumns.split(' ').length`，不在 JS 里重复维护一套 CSS 断点。
- 禁用卡片（`div[tabIndex]`）也参与 roving，保证禁用原因和复制入口可以被键盘访问。
- 分组折叠、目录切换、卡片被删除后，活动卡片回退到同一位置或最后一张。
- 鼠标点击或通过其他方式聚焦某张卡片时，同步更新该网格的活动卡片 ID，避免下次 Tab 回来时跳回旧位置。
- **不使用** `role="grid"`，保持原生链接列表的语义，只做焦点管理。
- 修饰键（Alt、Ctrl、Meta）按下时不拦截方向键，避免影响浏览器自身的快捷键。

**E2E**：只用键盘在一个分组内从第一张卡片走到第二行最后一张并打开；断言打开的是前台新标签页；断言复制按钮可以通过 Tab 到达、Shift+Tab 可以返回；点击第三张卡片后按 Tab 离开再 Shift+Tab 回来，焦点在第三张。

---

### M5.4-6　打字即搜（2.4B）

- **偏好开关**（S12，审核 Q7 / WCAG 2.1.4）：设置新增 `typeToSearch: boolean`，默认 `true`，在「外观与偏好」菜单中可以关闭。关闭后只保留 `/` 打开搜索。
- 在 `useGlobalShortcuts` 中新增（仅 `typeToSearch` 为 true 时生效）：`ev.key` 是单个字符且满足 `/^[a-z0-9]$/i`；`ctrlKey`、`metaKey`、`altKey` 都为 false（允许 Shift）；`!ev.repeat`；`!ev.isComposing`；`ev.keyCode !== 229`；目标不是 `input`、`textarea`、`select` 或 contentEditable；没有任何弹窗或菜单处于打开状态；`ev.getModifierState('AltGraph')` 为 false；`ev.key !== 'Dead'`。
- 满足条件时 `preventDefault()`，并调用 `openSearch({ initialQuery: ev.key })`。
- `SearchDialog` 新增 `initialQuery` 属性：在打开会话的 `useLayoutEffect` 中，用 `initialQuery` 代替空字符串，光标放到末尾；`initialQuery` 只在打开那一次被消费。
- 同时触发拼音预取。
- 中文输入法：不处理（按键会作为 229 / 组合输入被忽略），用户仍可以用 `/` 打开搜索。

**E2E**：在页面上输入 `nod` → 搜索框打开，值为 `nod`，NodeSeek 排第一；快速连续输入时字符不丢失、不重复；焦点在侧栏按钮上时输入同样生效；菜单打开时不生效；在偏好中关闭后输入字母不打开搜索，`/` 仍然有效。

---

### 贯穿项 C　搜索激活一致性合同（提前到 M5.2-3 之前实施）

`SearchDialog` 激活任意结果（书签或目录）时，在**两个时刻**做同一组检查（审核 M04）：

- **时刻 1**：按键 / 点击当下，发起导航之前；
- **时刻 2**：异步的 `tabs.getCurrent` 返回之后、`tabs.create` 调用**之前**（通过 `verify` 回调传入 `navigation.ts`）。

检查项：
1. 搜索会话 `sessionIdRef` 没有变化（面板没有被关闭后重开）；
2. 查询代次没有变化：新增 `queryGenRef`，输入值或范围每变一次 +1；激活时记录代次，时刻 2 再比对（单纯比较输入框文本不够，`a → ab → a` 会误判为一致）；
3. 结果所用索引的 `revision` 等于当前快照的 `revision`；
4. 目标仍然存在且可以激活：书签沿用 `verifyBookmarkLive`，目录用 `isFolderLive`。

任一项不满足就不打开，状态栏提示「结果已更新，请重新确认」。

**测试**
- 单测：索引 revision 落后于快照时按 Enter → 不打开；`getCurrent` 挂起期间修改查询 → 恢复后不调用 `tabs.create`。
- E2E 升级：`m1-extension.mjs` 约 1449–1473 行的用例目前允许「旧目标仍然有效时被打开」（见 1469 行注释，事后关闭了泄露出来的 NodeSeek 页）。改为严格断言：挂起 `getCurrent` → 修改查询 → 放行后**没有创建任何新标签页**，并删除事后关闭标签页的兜底代码。

### 贯穿项 D　多标签设置回归

见 M5.3-2 的 E2E 1–7，再加三项：主题、背景色在多个标签页之间的同步行为不变（回归现有断言）；`homeFolderMode` 修改后其他已打开标签页不跳转；`typeToSearch` 在一个标签页关闭后，其他已打开标签页随设置同步生效。

---

### M6-1　复测与真机签核（S10）

- 重新跑基准，生成 `docs/perf/v0.2.0.md`，与基线对比，判定口径同 §1 门槛。
- 真机签核清单（Chrome 134 for Testing 和当前稳定版；**macOS、Windows 都必测**，与 DEV_SPEC v1.2 一致；Linux 保留 CI 构建与 E2E 烟测）。如果手头没有 Windows 设备，需要在 DEV_SPEC v1.3 中明确把 Windows 改为「CI 烟测 + 已知风险」，并记录到 CHANGELOG，不能静默跳过：

| # | 项目 |
|---|---|
| 1 | `⌘/Ctrl+T` 打开后地址栏保持焦点，直接打字进入地址栏 |
| 2 | 点击页面后打字即搜（以及关闭开关后不触发）、`/` 打开搜索；中文输入法下 `/` 和 Enter 不会误触发 |
| 3 | 七个白名单内部页左键前台打开、中键后台打开（Windows 上用 Ctrl+点击） |
| 4 | 「在书签管理器中打开」定位到正确目录，Chrome 134 与稳定版都正常 |
| 5 | 上次目录、固定目录、书签栏三种模式下新开标签页的结果 |
| 6 | 宽屏 5 / 6 列，以及 200% 缩放 |
| 7 | 方向键导航和复制按钮的键盘可达性 |
| 8 | 冷启动暗色主题无闪屏 |
| 9 | 断网、缺图标时的回退 |
| 10 | 静置时零外联、无轮询 |

### M6-2　发布流程（4.3 修订版）

**改动文件**：新增 `.github/workflows/release.yml`；`assert-manifest.mjs`、`check-bundle.mjs`、`tests/e2e/m1-extension.mjs` 支持 `--dir <path>` 参数（默认值仍为 `.output/chrome-mv3`）；新增 `scripts/package-release.mjs`。

**流程（推送 `v*` tag 时触发，审核 M09 修订顺序）**

```
job verify（contents: read）
  1. checkout → pnpm/action-setup → setup-node 22 → pnpm install --frozen-lockfile
  2. 校验 tag == package.json version（构建前只能比这两项）
  3. typecheck → lint → check:readonly → test:unit
  4. pnpm build（只构建一次）
  5. 校验构建后 .output/chrome-mv3/manifest.json 的 version == tag
  6. check:manifest / check:bundle   --dir .output/chrome-mv3
  7. pnpm exec playwright-core install chromium --with-deps（与 ci.yml 相同，不能省）
  8. test:e2e --dir .output/chrome-mv3（E2E 必须实际打开搜索并加载拼音 chunk）
  9. package-release.mjs：
     - 在 .output/chrome-mv3 目录内部执行 zip -X -r，manifest.json 位于 ZIP 根目录
     - ZIP 输出到被打包目录之外：.output/release/bookmark-native-<ver>-chrome.zip
     - 排除 .DS_Store、__MACOSX 和以 . 开头的文件
     - 解压到临时目录 → 生成文件清单与逐文件 SHA256 → 与源目录逐一比对（只保证内容一致，不要求 ZIP 字节级可复现）
     - 断言 ZIP 中不包含 tests/、fixtures、manifest.key、*.map（如果构建不产出 map）
     - 生成 .zip.sha256
  10. 从 CHANGELOG.md 中提取 `## <ver>` 段落，写成 release-notes.md；提取不到则失败
  11. 上传 artifact：zip、sha256、release-notes.md
job release（needs: verify，contents: write）
  12. 下载 artifact → gh release create <tag> --notes-file release-notes.md，附带 ZIP 和 SHA256
```

**不使用 `wxt zip`**：它会重新构建一次，导致验证过的产物和发布的产物不是同一份。

### M6-3　文档与版本（S8）

- `DEV_SPEC.md` 升级到 **v1.3**，需要修改的章节：
  - §0：宽屏 4–6 列；白名单变为七个页面；拼音按需加载；首页目录记忆。
  - §1：功能表新增 F12 首页目录、F13 书签管理器入口、F14 目录搜索、F15 键盘导航。
  - §2.1：快捷键表新增方向键和打字即搜。
  - §3.4：说明 `bn_last_folder` / `bn_expanded` / `bn_collapsed` 存放在 `localStorage`，属于有意偏离；新增设置键 `homeFolderMode`、`homeFolderId`、`typeToSearch`。
  - §5.4：`invalidatedIds` 的语义扩为「失效节点」（含目录）。
  - §4.1 / §4.2：评分表新增 89 / 84 / 75 三档，以及目录结果。
  - §5.1：基准口径。
- README：版本号、`pnpm verify`、`pnpm bench`、白名单说明。删除 `verify:m1` 别名。
- 新增 `CHANGELOG.md`，从 `0.2.0` 开始记录。
- `package.json` 的版本改为 `0.2.0`。
- 把 `docs/Bookmark_Native_开发方案草稿_v0.1.pdf` 纳入版本管理（目前未跟踪）。

---

## 4. 测试矩阵汇总

| 条目 | 级别 | 单测 | E2E | 基准 | 语料 |
|---|---|---|---|---|---|
| A 索引去重 | P0 | ✓ | | ✓ | ✓ |
| 1.1 快照复用（条件） | P0 | ✓（5 例） | | ✓（A/B） | |
| 4.1 拆分 | P0 | 现有全过 | 现有全过 | ✓（无回退） | ✓ |
| C 一致性 | P0 | ✓ | ✓（升级 1469 行用例） | | |
| 1.2 拼音按需 | P0 | ✓ | ✓（5 个场景） | ✓ | ✓ |
| 选中保留修正 | P0 | ✓ | ✓ | | |
| 1.4 渲染 | P0 | Profiler 手测 | | ✓ | |
| 2.3 宽屏 | P0 | | ✓（按容器宽度） | | |
| S11 目录失效保护 | P0 | ✓ | ✓ | | |
| 2.1 首页记忆 | P0 / P1 | ✓ | ✓（7 例） | ✓（无闪动） | |
| S1 白名单 | P0 | ✓（含负向） | ✓（夹具替换 + 4 页） | | |
| 2.2 管理器入口 | P0 | ✓ | ✓（发起侧断言） | | |
| 3.1 段首 / 3.4 目录搜索 | P0 | ✓ | 3.4 ✓ | | ✓ |
| 3.3 混输 / 3.2 主机容错 | P1 | ✓ | | | ✓ |
| 2.4A 方向键 / 2.4B 打字即搜 | P1 | | ✓ | | |
| 4.3 发布 | P0 | 脚本自测 | 发布流水线 | | |

---

## 5. 风险与应对

| 风险 | 条目 | 应对 |
|---|---|---|
| 生产代码插桩带来开销或泄露 | 4.4 | 只用 `performance.mark` / `measure`，用完即清、每类最多 50 条；不存储、不联网 |
| 10k 灌数据太慢 | 4.4 | 每个数据集只建一次 profile 并复用；10k 不进 CI |
| 快照复用漏掉真实变化 | 1.1 | 精确比较字段覆盖全部 8 个属性和子节点顺序；A→B→A 用例；A/B 不达标不合入 |
| 拼音按需加载后首次搜索误开 | 1.2 | 拼音未就绪时不自动打开任何东西，就绪后要求再确认；强命中（≥ 86）和用户主动选择不受影响 |
| 异步导航窗口打开过期目标 | C | `tabs.create` 前二次校验会话、查询代次、revision、目标存活 |
| 已删除目录仍被导航 / 设为首页 | S11 | 后代目录 ID 一并失效，所有目录入口统一过 `isFolderLive` |
| 拆分重构破坏时序 | 4.1 | 每次只搬一块，单独提交；六类时序都有断言兜底 |
| `localStorage` 被清空或抛异常 | 2.1 | 只是界面状态，退回书签栏；首页模式只以 `storage.local` 为准 |
| 多标签互相覆盖导航状态 | 2.1 | 拆成独立键、按事件写入，不整包、不在 pagehide 保存 |
| 设置读取慢导致首页闪动 | 2.1 | 与书签树并行读取，最多等 150 ms；超时走降级路径并在基准中记录 |
| 白名单扩展被绕过 | S1 | 只做精确匹配，只用常量导航，子路径、参数和变体全部用单测断言为 blocked |
| 书签管理器 `?id=` 行为随 Chrome 版本变化 | 2.2 | 品牌类型 + 纯数字校验；发起侧断言；在 134 和稳定版上真机签核 |
| 目录结果改变回车习惯 | 3.4 | 默认选中最佳书签；只有 `wholeFolderExact` 且书签弱匹配时才选目录 |
| 评分档位互相干扰 | 3.x | 语料先行，target 用例带竞争夹具，每个 PR 都要全部通过 |
| 方向键与焦点恢复冲突 | 2.4A | 复用 M3 焦点断言；有修饰键时不拦截；不跨组 |
| 打字即搜吃掉浏览器快捷键或干扰辅助技术 | 2.4B | 只接管无修饰键的字母和数字；可在偏好中关闭 |
| 发布物和验证物不一致 | 4.3 | 只构建一次 + 解压后逐文件比对哈希 |
| 范围过大 | 全局 | P0 / P1 / P2 分级，P1 可顺延到 0.2.x |

---

## 6. Backlog（不在 v0.2.0 范围内）

- S4 导航锁按目标加锁（只允许后台、不同目标并发）
- S6 内部页专属图标（同步修改 Monogram 断言）
- S7 内部页中文别名
- 网格方向键跨分组导航
- F11：文件夹批量打开（先预告数量、剔除禁用项、二次确认）、用户自定义别名
- 空查询时显示「最近添加」（原生 `dateAdded`）
- 卡片级「在书签管理器中打开所在目录」入口
- 目录名的全拼首字母混输
- 侧栏 `role="tree"` 与方向键支持
- 全局「使用字母图标」外观选项
- Tooltip 改为渲染后测量定位
- 「严格原生顺序」（链接和文件夹交错显示）选项
- 工具栏 popup 搜索（不需要 Service Worker）

---

## 7. 审核记录（GPT-6.3-Astra，2026-12-15）

**结论**：修改后可以进入开发。r1 已全部采纳下列「必须修改」项。

### 7.1 必须修改项及处理

| 编号 | 问题 | 处理位置 |
|---|---|---|
| Q1 / S3 | `navState` 整包写入会跨标签互相覆盖；`bn_home_cache` 引入第二个数据来源 | M5.3-2：拆成独立键、按事件写；取消首帧缓存，与书签树并行读取 + 150 ms 有界等待 |
| Q4 | pending 规则过宽又过窄；无 `selectedId` 时无法进入 pending；取消条件不全 | M5.2-3：取消自动提交，就绪后要求再确认；≥ 86 强命中立即打开；多词、无结果纳入；补全取消条件 |
| Q6 | `xiaohongs`、`gongs` 不能证明混输；DP 缺方式标记；调用位置；32 的限制范围 | M5.4-3 |
| M01 | 基准口径：`appReady` ≠ 可点击、单帧不够、`xhs` 被别名命中、冷暖未定义、多开 heap 去重 | M5.0-1 |
| M02 | 多根 / 受管结构无法用 API 构造 | M5.0-1：分为真实浏览器数据集与合成领域模型数据集 |
| M03 | 预取与「始终不加载」的验收冲突 | M5.2-3：按场景分别验收 |
| M04 | 异步导航窗口没有二次校验；E2E 1469 行允许旧目标被打开 | 贯穿项 C：两个时刻校验 + 查询代次；E2E 升级为严格断言 |
| M05 | 删除子树时后代目录未失效 | 新增 M5.3-0 目录失效保护 |
| M06 | 首页两个键需成组提交；固定目录删除；写入失败不能提示成功 | M5.3-2「首页模式写入」 |
| M07 | 不要把 `runBookmarkSearch` 改成联合类型；容错只看书签结果 | M5.4-2：独立集合 + 组合层 |
| M08 | 语料误标 | M5.0-2：以实际运行结果定性，target 带竞争夹具 |
| M09 | 发布流程顺序、缺 Chromium 安装、未传递 CHANGELOG | M6-2 |
| M10 | `verify` 改名时机、10% / 20% 口径、Windows 签核 | §1 门槛、M5.0-0、M6-1 |

### 7.2 建议修改项及处理

| 编号 | 处理 |
|---|---|
| Q2 插桩生命周期、API 与克隆拆分、测试侧计数 | 已采纳（M5.0-1） |
| Q3 阈值只作调查门槛，A/B 决定 | 已采纳（M5.1-2） |
| Q5 `wholeFolderExact` + 完整默认选中表 | 已采纳（M5.4-2） |
| Q7 Shift+Tab、点击同步活动 ID、打字即搜可关闭 | 已采纳（M5.4-5、M5.4-6、S12） |
| Q8 白名单类型、负向用例、S6 断言影响、主机容错只对 HTTP | 已采纳（M5.3-3、M5.4-4） |
| Q9 只保证内容一致；ZIP 放在打包目录之外 | 已采纳（M6-2） |
| Q10 范围收敛 | 已采纳：§0.4 P0 / P1 / P2 分级 |
| `lastRawTree` 生命周期、两个 useMemo 的内存 | 已采纳（M5.1-1、M5.1-2） |
| S4 只允许后台不同目标并发 | 已记录，S4 推迟 |
| S5 不是硬前置 | 已采纳（M5.2-6） |
| `not-needed` 受中文系统目录名影响 | 已采纳（M5.2-3 加载时机第 4 条） |
| 目录索引 `pathStr` O(N²) | 已采纳（M5.4-2） |
| 目录混输口径前后矛盾 | 已统一：v0.2.0 只有书签标题支持混输 |
| 宽屏断点按容器宽度测 | 已采纳（M5.3-1） |
| H1 三个渲染分支、菜单宽 176 px | 已采纳（M5.3-2，抽出 `FolderHeading`） |
| 管理器 URL 断言不稳定 | 已采纳（M5.3-4，发起侧断言） |
| 不满行方向键语义 | 已采纳（M5.4-5） |
| 编号清理验收过严 | 已采纳（M5.2-2） |

### 7.3 用户确认（2026-12-15，四项全部同意）

1. P1 五项未完成时顺延到 0.2.x，不阻塞 0.2.0 发布。
2. Windows 真机签核降级为「CI 烟测 + 已知风险」，写入 DEV_SPEC v1.3 与 CHANGELOG。
3. 拼音未就绪时 Enter 不自动打开、就绪后再确认，接受。
4. 打字即搜默认开启、可在偏好中关闭。
