/**
 * Deterministic benchmark datasets (DEV_PLAN v1.3 M5.0-1).
 *
 * Browser datasets are plain nested specs seeded into the bookmarks bar through
 * `chrome.bookmarks.create` inside the test context only. Every browser dataset contains the
 * non-alias Chinese fixture 「青藤笔记」 so the first pinyin query (`qtbj`) measures real
 * phonetic matching instead of a site alias hit. Its host (`notes-hub.example`) matches neither
 * `qtbj` nor `qingteng`, and it is never the first node in DFS order (no tie-break by position).
 */

export const PINYIN_FIXTURE_TITLE = '青藤笔记';
export const PINYIN_FIXTURE_QUERY = 'qtbj';
export const PINYIN_FIXTURE_FULL_QUERY = 'qingteng';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const EN_WORDS = [
  'Cloud', 'Console', 'Docs', 'Dashboard', 'Monitor', 'Proxy', 'Panel', 'Admin', 'Status', 'Mail',
  'Notes', 'Board', 'Wiki', 'Tracker', 'Store', 'Router', 'Gateway', 'Metrics', 'Deploy', 'Backup',
];
const ZH_WORDS = [
  '控制台', '文档', '服务器', '监控', '工单', '审批', '报表', '网盘', '论坛', '博客',
  '面板', '后台', '笔记', '日历', '邮箱', '数据', '订单', '仓库', '客服', '财务',
];
const FOLDER_WORDS = ['工作', '运维', 'AI', 'VPS', '学习', '工具', '社区', '公司', 'Dev', '娱乐'];

function makeTitle(rand, i) {
  const r = rand();
  if (r < 0.4) return `${EN_WORDS[Math.floor(rand() * EN_WORDS.length)]} ${EN_WORDS[Math.floor(rand() * EN_WORDS.length)]} ${i}`;
  if (r < 0.8) return `${ZH_WORDS[Math.floor(rand() * ZH_WORDS.length)]}${ZH_WORDS[Math.floor(rand() * ZH_WORDS.length)]}${i}`;
  return `${EN_WORDS[Math.floor(rand() * EN_WORDS.length)]}${ZH_WORDS[Math.floor(rand() * ZH_WORDS.length)]} ${i}`;
}

function makeUrl(rand, i) {
  const host = `site${Math.floor(rand() * 400)}.example`;
  const port = rand() < 0.1 ? `:${8000 + Math.floor(rand() * 1000)}` : '';
  return `https://${host}${port}/p/${i}`;
}

function link(rand, i) {
  return { title: makeTitle(rand, i), url: makeUrl(rand, i) };
}

const PINYIN_FIXTURE = { title: PINYIN_FIXTURE_TITLE, url: 'https://notes-hub.example/n/1' };
const FIXTURE_POSITION = 3;

/** Places the fixture at a fixed non-first position among the top-level nodes. */
function withFixture(top) {
  const out = [...top];
  out.splice(Math.min(FIXTURE_POSITION, out.length), 0, PINYIN_FIXTURE);
  return out;
}

/** ~100 links: 6 top folders, 2 nested levels, mixed titles, ~10% ports. */
function real100() {
  const rand = mulberry32(100);
  let n = 0;
  const top = [];
  for (let i = 0; i < 15; i++) top.push(link(rand, n++));
  for (let f = 0; f < 6; f++) {
    const children = [];
    for (let i = 0; i < 9; i++) children.push(link(rand, n++));
    const sub = [];
    for (let i = 0; i < 5; i++) sub.push(link(rand, n++));
    children.push({ title: `${FOLDER_WORDS[f]} 子目录`, children: sub });
    top.push({ title: FOLDER_WORDS[f], children });
  }
  return withFixture(top);
}

/** 100 links in a single folder (card rendering pressure). */
function flat100() {
  const rand = mulberry32(101);
  const items = [];
  for (let i = 0; i < 99; i++) items.push(link(rand, i));
  return withFixture(items);
}

function hierarchical(total, seed, fanout, perFolder) {
  const rand = mulberry32(seed);
  let n = 0;
  const top = [];
  const makeFolder = (depth, label) => {
    const children = [];
    for (let i = 0; i < perFolder && n < total; i++) children.push(link(rand, n++));
    if (depth < 3) {
      for (let k = 0; k < fanout && n < total; k++) {
        children.push(makeFolder(depth + 1, `${label}-${k}`));
      }
    }
    return { title: `${FOLDER_WORDS[(depth * 3 + label.length) % FOLDER_WORDS.length]} ${label}`, children };
  };
  let idx = 0;
  while (n < total) top.push(makeFolder(1, `F${idx++}`));
  return withFixture(top);
}

export const BROWSER_DATASETS = {
  real100,
  flat100,
  mixed1k: () => hierarchical(1000, 1000, 3, 12),
  deep10k: () => hierarchical(10000, 10000, 4, 18),
};

export function countLinks(spec) {
  let count = 0;
  const stack = [...spec];
  while (stack.length > 0) {
    const node = stack.pop();
    if (node.url) count += 1;
    if (node.children) stack.push(...node.children);
  }
  return count;
}

/** Runs inside the extension page: seeds `spec` under the bookmarks bar using the test context API. */
export async function seedInPage(spec) {
  const tree = await chrome.bookmarks.getTree();
  const roots = tree[0]?.children ?? [];
  const bar = roots.find((n) => n.folderType === 'bookmarks-bar') ?? roots[0];
  const stack = spec.map((node) => ({ node, parentId: bar.id })).reverse();
  let created = 0;
  while (stack.length > 0) {
    const { node, parentId } = stack.pop();
    const res = await chrome.bookmarks.create(
      node.url ? { parentId, title: node.title, url: node.url } : { parentId, title: node.title },
    );
    created += 1;
    if (node.children) {
      for (let i = node.children.length - 1; i >= 0; i--) {
        stack.push({ node: node.children[i], parentId: res.id });
      }
    }
  }
  return { barId: bar.id, created };
}
