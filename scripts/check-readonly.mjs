import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ALLOWED_ADAPTER_REL = 'src/platform/chrome/bookmarks.readonly.ts';
const PRODUCTION_DIRS = ['entrypoints', 'src', 'public'];
const SOURCE_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);

const ALLOWED_CHROME_NAMESPACES_OUTSIDE_ADAPTER = new Set(['storage', 'tabs', 'runtime']);
const ALLOWED_CHROME_NAMESPACES_IN_ADAPTER = new Set(['bookmarks']);

const ALLOWED_BOOKMARK_EVENT_PROPS = new Set([
  'onCreated',
  'onRemoved',
  'onChanged',
  'onMoved',
  'onChildrenReordered',
  'onImportBegan',
  'onImportEnded',
]);

const ALLOWED_BOOKMARK_PROPS = new Set(['getTree', ...ALLOWED_BOOKMARK_EVENT_PROPS]);
const ALLOWED_EVENT_METHODS = new Set(['addListener', 'removeListener']);
const FORBIDDEN_WRITE_PROPS = new Set(['create', 'update', 'move', 'remove', 'removeTree']);
const GLOBAL_ROOT_NAMES = new Set(['globalThis', 'window', 'self']);
const BROWSER_ROOT_NAMES = new Set(['chrome', 'browser']);
const FORBIDDEN_TEST_MODULES = new Set(['wxt/testing', 'vitest', '@testing-library/react', 'playwright-core']);

function normalizeRel(filePath, rootDir) {
  return path.relative(rootDir, filePath).split(path.sep).join('/');
}

function unwrap(node) {
  let cur = node;
  while (cur) {
    if (
      ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isTypeAssertionExpression(cur) ||
      ts.isNonNullExpression(cur) ||
      (ts.isSatisfiesExpression && ts.isSatisfiesExpression(cur))
    ) {
      cur = cur.expression;
    } else {
      break;
    }
  }
  return cur;
}

/**
 * Climbs outward through transparent runtime wrappers (parens, non-null !, as, satisfies)
 * so we see the true syntactic parent consuming an expression's runtime value.
 */
function climbWrappers(node) {
  let cur = node;
  while (cur.parent) {
    const p = cur.parent;
    if (
      ts.isParenthesizedExpression(p) ||
      ts.isNonNullExpression(p) ||
      (ts.isAsExpression(p) && p.expression === cur) ||
      (ts.isTypeAssertionExpression(p) && p.expression === cur) ||
      (ts.isSatisfiesExpression && ts.isSatisfiesExpression(p) && p.expression === cur)
    ) {
      cur = p;
    } else {
      break;
    }
  }
  return cur;
}

/**
 * Returns true if `node` sits strictly inside a compile-time TypeScript type position
 * (erased at runtime; does NOT treat runtime `typeof expr` TypeOfExpression as type-only).
 */
function isInTypeOnlyPosition(node) {
  let cur = node;
  while (cur.parent) {
    const p = cur.parent;
    if (ts.isTypeNode(p)) return true;
    if (ts.isInterfaceDeclaration(p) || ts.isTypeAliasDeclaration(p)) return true;
    if (ts.isImportDeclaration(p) && p.importClause?.isTypeOnly) return true;
    if (ts.isImportSpecifier(p) && p.isTypeOnly) return true;
    if (
      (ts.isAsExpression(p) ||
        ts.isTypeAssertionExpression(p) ||
        (ts.isSatisfiesExpression && ts.isSatisfiesExpression(p))) &&
      p.type === cur
    ) {
      return true;
    }
    if (
      (ts.isVariableDeclaration(p) ||
        ts.isParameter(p) ||
        ts.isPropertySignature(p) ||
        ts.isPropertyDeclaration(p) ||
        ts.isFunctionLike(p)) &&
      p.type === cur
    ) {
      return true;
    }
    cur = p;
  }
  return false;
}

/**
 * Returns true if an identifier is a non-value declaration/property-key token rather than a runtime variable reference.
 */
function isNonValueIdentifier(id) {
  const p = id.parent;
  if (!p) return false;
  if (ts.isPropertyAccessExpression(p) && p.name === id) return true;
  if (ts.isPropertyAssignment(p) && p.name === id) return true;
  if (ts.isBindingElement(p) && (p.propertyName === id || p.name === id)) return true;
  if (ts.isParameter(p) && p.name === id) return true;
  if (ts.isVariableDeclaration(p) && p.name === id) return true;
  if (ts.isFunctionDeclaration(p) && p.name === id) return true;
  if (ts.isFunctionExpression(p) && p.name === id) return true;
  if (ts.isClassDeclaration(p) && p.name === id) return true;
  if (ts.isClassExpression(p) && p.name === id) return true;
  if (ts.isMethodDeclaration(p) && p.name === id) return true;
  if (ts.isPropertyDeclaration(p) && p.name === id) return true;
  if (ts.isGetAccessorDeclaration(p) && p.name === id) return true;
  if (ts.isSetAccessorDeclaration(p) && p.name === id) return true;
  if (ts.isEnumMember(p) && p.name === id) return true;
  if (ts.isLabeledStatement(p) && p.label === id) return true;
  if (ts.isBreakOrContinueStatement(p) && p.label === id) return true;
  if (ts.isImportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)) return true;
  if (ts.isExportSpecifier(p)) return true;
  return false;
}

function getStaticPropName(expr) {
  const u = unwrap(expr);
  if (ts.isStringLiteral(u) || ts.isNoSubstitutionTemplateLiteral(u)) {
    return u.text;
  }
  return null;
}

function getBindingPropName(el) {
  if (el.propertyName) {
    if (ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName)) {
      return el.propertyName.text;
    }
    if (ts.isComputedPropertyName(el.propertyName)) {
      return getStaticPropName(el.propertyName.expression);
    }
    return null;
  }
  return ts.isIdentifier(el.name) ? el.name.text : null;
}

function findGlobalAssignmentDestructuringViolations(node, isGlobalFn) {
  const hits = [];
  if (
    !ts.isBinaryExpression(node) ||
    node.operatorToken.kind !== ts.SyntaxKind.EqualsToken ||
    !isGlobalFn(node.right)
  ) {
    return hits;
  }
  const lhs = unwrap(node.left);
  if (!ts.isObjectLiteralExpression(lhs)) return hits;

  for (const propNode of lhs.properties) {
    if (ts.isSpreadAssignment(propNode)) {
      hits.push({ node: propNode, message: 'Rest destructuring from globalThis/window/self is forbidden.' });
    } else if (ts.isShorthandPropertyAssignment(propNode) && BROWSER_ROOT_NAMES.has(propNode.name.text)) {
      hits.push({
        node: propNode,
        message: 'Assignment destructuring of chrome/browser from globalThis/window/self is forbidden.',
      });
    } else if (ts.isPropertyAssignment(propNode)) {
      const name =
        ts.isIdentifier(propNode.name) || ts.isStringLiteral(propNode.name)
          ? propNode.name.text
          : ts.isComputedPropertyName(propNode.name)
            ? getStaticPropName(propNode.name.expression)
            : null;
      if (!name || BROWSER_ROOT_NAMES.has(name)) {
        hits.push({
          node: propNode,
          message: 'Assignment destructuring of chrome/browser from globalThis/window/self is forbidden.',
        });
      }
    }
  }
  return hits;
}

function getScriptKind(relPath) {
  if (relPath.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (relPath.endsWith('.ts') || relPath.endsWith('.mts') || relPath.endsWith('.cts')) return ts.ScriptKind.TS;
  if (relPath.endsWith('.jsx')) return ts.ScriptKind.JSX;
  return ts.ScriptKind.JS;
}

/**
 * Checks whether a module specifier targets tests/** via relative paths OR WXT project aliases (@/, ~/, @@/, ~~/).
 */
function resolvesIntoTestsDir(relPath, specifier) {
  const clean = specifier.split('?')[0].split('#')[0];
  if (/^(?:@@?|~~?)\//.test(clean)) {
    const stripped = path.posix.normalize(clean.replace(/^(?:@@?|~~?)\//, ''));
    return stripped === 'tests' || stripped.startsWith('tests/') || stripped.includes('/tests/');
  }
  if (!clean.startsWith('.')) return false;
  const fromDir = path.posix.dirname(relPath);
  const resolved = path.posix.normalize(path.posix.join(fromDir, clean));
  return resolved === 'tests' || resolved.startsWith('tests/') || resolved.includes('/tests/');
}

function isDirectCliExecution(metaUrl, argv1) {
  if (!argv1) return false;
  try {
    return fs.realpathSync(fileURLToPath(metaUrl)) === fs.realpathSync(path.resolve(argv1));
  } catch {
    return false;
  }
}

/**
 * Pure AST analyzer exported for both CLI execution and negative unit tests.
 *
 * Convergent allowlist security policy (R3-B1):
 * - Pure TypeScript type references (e.g. `typeof chrome.bookmarks`) are allowed.
 * - At runtime, `chrome` / `browser` / `globalThis.chrome` / `wxt/browser` MUST NOT escape as a
 *   standalone value (no default function params, no binding defaults, no destructuring assignments,
 *   no aliasing, no passing as arguments, no dynamic bracket indexing).
 * - Outside the adapter, runtime Chrome root expressions may ONLY appear as direct static
 *   PropertyAccessExpression for `storage`, `tabs`, or `runtime`.
 * - Inside `src/platform/chrome/bookmarks.readonly.ts`, runtime Chrome root expressions may ONLY
 *   access `.bookmarks`, whose members are strictly allowlisted to `getTree` and the 7 read-only
 *   events (and only `.addListener` / `.removeListener` on those events).
 */
export function scanSourceForBookmarkViolations(relPath, sourceText) {
  const violations = [];
  const isAdapter = relPath === ALLOWED_ADAPTER_REL;
  const allowedNamespaces = isAdapter
    ? ALLOWED_CHROME_NAMESPACES_IN_ADAPTER
    : ALLOWED_CHROME_NAMESPACES_OUTSIDE_ADAPTER;

  const sf = ts.createSourceFile(relPath, sourceText, ts.ScriptTarget.Latest, true, getScriptKind(relPath));

  const globalAliases = new Set(GLOBAL_ROOT_NAMES);
  const browserAliases = new Set();
  const wxtNamespaceAliases = new Set();
  const bookmarksAliases = new Set();
  const bookmarksEventAliases = new Set();
  const bookmarksGetterFns = new Set();

  function addViolation(node, message) {
    const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    violations.push(`${relPath}:${line + 1}:${character + 1} ${message}`);
  }

  function isGlobalExpr(node) {
    const u = unwrap(node);
    return ts.isIdentifier(u) && globalAliases.has(u.text);
  }

  /**
   * Returns true if `node` is a runtime browser-root expression:
   * - `chrome` / `browser` identifier (unbound)
   * - `globalThis.chrome` / `window.chrome` / `self.browser` / `globalThis['chrome']`
   * - imported alias from `wxt/browser` / `webextension-polyfill`
   */
  function isBrowserRootExpr(node) {
    if (isInTypeOnlyPosition(node)) return false;
    const u = unwrap(node);

    if (ts.isIdentifier(u)) {
      if (isNonValueIdentifier(u)) return false;
      return BROWSER_ROOT_NAMES.has(u.text) || browserAliases.has(u.text);
    }

    if (ts.isPropertyAccessExpression(u)) {
      const base = unwrap(u.expression);
      if (isGlobalExpr(base) && BROWSER_ROOT_NAMES.has(u.name.text)) return true;
      if (
        ts.isIdentifier(base) &&
        wxtNamespaceAliases.has(base.text) &&
        (u.name.text === 'browser' || u.name.text === 'fakeBrowser')
      ) {
        return true;
      }
    }

    if (ts.isElementAccessExpression(u)) {
      const base = unwrap(u.expression);
      const prop = getStaticPropName(u.argumentExpression);
      if (isGlobalExpr(base) && prop && BROWSER_ROOT_NAMES.has(prop)) return true;
      if (
        ts.isIdentifier(base) &&
        wxtNamespaceAliases.has(base.text) &&
        (prop === 'browser' || prop === 'fakeBrowser')
      ) {
        return true;
      }
    }

    return false;
  }

  function isBookmarksAccessExpr(node) {
    if (isInTypeOnlyPosition(node)) return false;
    const u = unwrap(node);
    if (ts.isPropertyAccessExpression(u) && u.name.text === 'bookmarks') {
      return isBrowserRootExpr(u.expression);
    }
    if (ts.isElementAccessExpression(u)) {
      const prop = getStaticPropName(u.argumentExpression);
      if (prop === 'bookmarks' && isBrowserRootExpr(u.expression)) return true;
    }
    return false;
  }

  function isBookmarksValueExpr(node) {
    if (isInTypeOnlyPosition(node)) return false;
    const u = unwrap(node);
    if (isBookmarksAccessExpr(u)) return true;
    if (ts.isIdentifier(u) && !isNonValueIdentifier(u) && bookmarksAliases.has(u.text)) return true;
    if (ts.isCallExpression(u)) {
      const callee = unwrap(u.expression);
      if (ts.isIdentifier(callee) && bookmarksGetterFns.has(callee.text)) return true;
    }
    return false;
  }

  function isBookmarksEventExpr(node) {
    if (isInTypeOnlyPosition(node)) return false;
    const u = unwrap(node);
    if (ts.isIdentifier(u) && !isNonValueIdentifier(u) && bookmarksEventAliases.has(u.text)) return true;
    if (ts.isPropertyAccessExpression(u) && isBookmarksValueExpr(u.expression)) {
      return ALLOWED_BOOKMARK_EVENT_PROPS.has(u.name.text);
    }
    if (ts.isElementAccessExpression(u) && isBookmarksValueExpr(u.expression)) {
      const prop = getStaticPropName(u.argumentExpression);
      return Boolean(prop && ALLOWED_BOOKMARK_EVENT_PROPS.has(prop));
    }
    return false;
  }

  // Pass 0: Module specifiers (forbid tests/** & test libs; track wxt/browser aliases)
  function inspectModuleSpecifiers(node) {
    let spec = null;
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      spec = node.moduleSpecifier.text;
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      spec = node.moduleSpecifier.text;
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require')) &&
      node.arguments.length >= 1 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      spec = node.arguments[0].text;
    }

    if (spec) {
      if (FORBIDDEN_TEST_MODULES.has(spec) || spec.startsWith('wxt/testing/') || resolvesIntoTestsDir(relPath, spec)) {
        addViolation(node, `Production module must not import test-only dependency or fixture "${spec}".`);
      }

      if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly && (spec === 'wxt/browser' || spec === 'webextension-polyfill')) {
        const clause = node.importClause;
        if (clause?.name) browserAliases.add(clause.name.text);
        if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
          wxtNamespaceAliases.add(clause.namedBindings.name.text);
        }
        if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            if (el.isTypeOnly) continue;
            const orig = (el.propertyName ?? el.name).text;
            if (orig === 'browser' || orig === 'fakeBrowser') {
              browserAliases.add(el.name.text);
            }
            if (orig === 'bookmarks') {
              bookmarksAliases.add(el.name.text);
              if (!isAdapter) {
                addViolation(el, 'Disallowed direct import of bookmarks API outside read-only adapter.');
              }
            }
          }
        }
      }
    }

    ts.forEachChild(node, inspectModuleSpecifiers);
  }
  inspectModuleSpecifiers(sf);

  // Pass 1: Fixed-point alias propagation for globals, adapter bookmarks aliases & getters
  function collectOnce() {
    let changed = false;
    const add = (set, name) => {
      if (name && !set.has(name)) {
        set.add(name);
        changed = true;
      }
    };

    function fnReturnsBookmarks(body) {
      if (!body) return false;
      if (!ts.isBlock(body)) return isBookmarksValueExpr(body);
      let found = false;
      const walkBody = (n) => {
        if (ts.isReturnStatement(n) && n.expression && isBookmarksValueExpr(n.expression)) {
          found = true;
        }
        if (!ts.isFunctionLike(n)) ts.forEachChild(n, walkBody);
      };
      ts.forEachChild(body, walkBody);
      return found;
    }

    function walk(node) {
      if (isInTypeOnlyPosition(node)) return;

      if (ts.isVariableDeclaration(node) && node.initializer && ts.isIdentifier(node.name)) {
        const init = unwrap(node.initializer);
        if (isGlobalExpr(init)) add(globalAliases, node.name.text);
        if (isBookmarksValueExpr(init)) add(bookmarksAliases, node.name.text);
        if (isBookmarksEventExpr(init)) add(bookmarksEventAliases, node.name.text);
        if ((ts.isArrowFunction(init) || ts.isFunctionExpression(init)) && fnReturnsBookmarks(init.body)) {
          add(bookmarksGetterFns, node.name.text);
        }
      }

      if (ts.isFunctionDeclaration(node) && node.name && node.body && fnReturnsBookmarks(node.body)) {
        add(bookmarksGetterFns, node.name.text);
      }

      ts.forEachChild(node, walk);
    }

    walk(sf);
    return changed;
  }

  for (let i = 0; i < 10; i++) {
    if (!collectOnce()) break;
  }

  // Pass 2: Convergent strict allowlist enforcement
  function enforce(node) {
    if (isInTypeOnlyPosition(node)) return;

    // Rule A: Every runtime browser-root expression MUST be immediately consumed by a direct static
    // PropertyAccessExpression to an allowlisted namespace (storage/tabs/runtime outside adapter; bookmarks inside adapter).
    // This mathematically blocks ALL standalone value propagation: default params (= chrome),
    // binding defaults ({ a = chrome }), destructuring assignments (({ bookmarks } = chrome)),
    // variable aliasing (const c = chrome), passing as arguments (fn(chrome)), dynamic indexing (chrome[k]), etc.
    if (isBrowserRootExpr(node)) {
      const outer = climbWrappers(node);
      const parent = outer.parent;
      // Avoid double-reporting when `node` is e.g. identifier `chrome` inside `globalThis.chrome` (already handled on outer expr)
      const isDirectStaticPropAccess =
        parent && ts.isPropertyAccessExpression(parent) && parent.expression === outer;

      if (!isDirectStaticPropAccess) {
        addViolation(
          node,
          'Runtime Chrome/browser root object must not propagate as a standalone value (use direct static property access like chrome.storage / chrome.tabs).',
        );
      } else {
        const ns = parent.name.text;
        if (!allowedNamespaces.has(ns)) {
          addViolation(
            parent,
            ns === 'bookmarks'
              ? 'Direct access to chrome/browser.bookmarks is only permitted in src/platform/chrome/bookmarks.readonly.ts.'
              : `Disallowed Chrome/browser namespace ".${ns}" in ${relPath}.`,
          );
        }
      }
    }

    // Rule B: Disallow destructuring `chrome` or `browser` out of globalThis/window/self (including nested destructuring,
    // parameter destructuring, and assignment destructuring like `({ chrome: c } = globalThis)`).
    if (ts.isObjectBindingPattern(node)) {
      // Check if this binding pattern is initialized from a global root or browser root
      const p = node.parent;
      let rhs = null;
      if (ts.isVariableDeclaration(p) && p.name === node) rhs = p.initializer;
      else if (ts.isParameter(p) && p.name === node) rhs = p.initializer;
      else if (ts.isBindingElement(p) && p.name === node) rhs = p.initializer;

      if (rhs && isGlobalExpr(rhs)) {
        for (const el of node.elements) {
          const prop = getBindingPropName(el);
          if (el.dotDotDotToken || !prop || BROWSER_ROOT_NAMES.has(prop)) {
            addViolation(el, 'Destructuring chrome/browser from globalThis/window/self is forbidden.');
          }
        }
      }
    }

    // Rule B2: Assignment destructuring from globalThis/window/self: `({ chrome } = globalThis)`
    for (const hit of findGlobalAssignmentDestructuringViolations(node, isGlobalExpr)) {
      addViolation(hit.node, hit.message);
    }

    // Rule C: Disallow computed access on globalThis/window/self for 'chrome'/'browser' or dynamic key
    if (ts.isElementAccessExpression(node) && isGlobalExpr(node.expression)) {
      const prop = getStaticPropName(node.argumentExpression);
      if (prop === null) {
        // A key that cannot be resolved statically could name `chrome` / `browser`: reject conservatively
        addViolation(node, 'Computed access on globalThis/window/self with a dynamic key is forbidden.');
      } else if (BROWSER_ROOT_NAMES.has(prop)) {
        // Already checked as BrowserRootExpr above, plus explicitly disallow bracket form
        addViolation(node, `Bracket access to globalThis["${prop}"] is forbidden; use direct static property access.`);
      }
    }

    // Rule D: Inside adapter (or anywhere a bookmarks value appears), strictly allowlist properties & prevent escape
    if (isBookmarksValueExpr(node)) {
      const outer = climbWrappers(node);
      const parent = outer.parent;

      if (ts.isPropertyAccessExpression(parent) && parent.expression === outer) {
        const prop = parent.name.text;
        if (!ALLOWED_BOOKMARK_PROPS.has(prop)) {
          addViolation(
            parent,
            FORBIDDEN_WRITE_PROPS.has(prop)
              ? `Forbidden Chrome bookmarks write API ".${prop}" detected.`
              : `Non-allowlisted Chrome bookmarks property ".${prop}" detected.`,
          );
        }
      } else if (ts.isElementAccessExpression(parent) && parent.expression === outer) {
        addViolation(parent, 'Bracket property access on chrome.bookmarks is forbidden.');
      } else if (
        // Allow inside adapter: `const api = globalThis.chrome?.bookmarks`, `if (!api ...)`, `return api` inside getter
        isAdapter &&
        ((ts.isVariableDeclaration(parent) && parent.initializer === outer && ts.isIdentifier(parent.name)) ||
          (ts.isReturnStatement(parent) && parent.expression === outer) ||
          (ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken) ||
          (ts.isBinaryExpression(parent) &&
            (parent.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
              parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
              parent.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
              parent.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken)))
      ) {
        // Allowed internal null-check / adapter helper flow
      } else {
        addViolation(
          node,
          'chrome.bookmarks value must not be destructured, reassigned, passed as default/argument, or escaped.',
        );
      }
    }

    // Rule E: Bookmarks event objects may ONLY invoke .addListener / .removeListener
    if (isBookmarksEventExpr(node)) {
      const outer = climbWrappers(node);
      const parent = outer.parent;
      if (ts.isPropertyAccessExpression(parent) && parent.expression === outer) {
        const prop = parent.name.text;
        if (!ALLOWED_EVENT_METHODS.has(prop)) {
          addViolation(
            parent,
            `Forbidden property ".${prop}" on bookmarks event object (only addListener/removeListener allowed).`,
          );
        }
      } else if (ts.isElementAccessExpression(parent) && parent.expression === outer) {
        addViolation(parent, 'Bracket property access on bookmarks event object is forbidden.');
      }
    }

    ts.forEachChild(node, enforce);
  }
  enforce(sf);

  return violations;
}

/**
 * Layer 3: Scope-aware AST scan of compiled JS/MJS production output.
 * Enforces the same convergent rule on unbound global `chrome`/`browser` (no standalone propagation,
 * no default params/destructuring/assignment escape) and strictly forbids any write API on `.bookmarks`,
 * while avoiding false positives on ordinary business objects or shadowed vendor local variables.
 */
export function scanBuiltOutputForBookmarkWrites(outDir) {
  const violations = [];
  if (!fs.existsSync(outDir)) return violations;

  const files = [];
  function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name.endsWith('.js') || e.name.endsWith('.mjs')) files.push(full);
    }
  }
  walk(outDir);

  const ALLOWED_BUILT_CHROME_NS = new Set(['storage', 'tabs', 'runtime', 'bookmarks']);

  for (const file of files) {
    const rel = normalizeRel(file, outDir);
    const code = fs.readFileSync(file, 'utf8');
    const sf = ts.createSourceFile(rel, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

    // Lexical stack of Maps: varName -> 'global' | 'browser' | 'bookmarks' | 'other'
    const scopes = [
      new Map([
        ['globalThis', 'global'],
        ['window', 'global'],
        ['self', 'global'],
        ['chrome', 'browser'],
        ['browser', 'browser'],
      ]),
    ];

    function lookupKind(name) {
      for (let i = scopes.length - 1; i >= 0; i--) {
        if (scopes[i].has(name)) return scopes[i].get(name);
      }
      return 'other';
    }

    function classifyBuiltExpr(expr) {
      const u = unwrap(expr);
      if (ts.isIdentifier(u)) {
        if (isNonValueIdentifier(u)) return 'other';
        return lookupKind(u.text);
      }
      if (ts.isPropertyAccessExpression(u)) {
        const baseKind = classifyBuiltExpr(u.expression);
        if (baseKind === 'global' && BROWSER_ROOT_NAMES.has(u.name.text)) return 'browser';
        if (baseKind === 'browser' && u.name.text === 'bookmarks') return 'bookmarks';
        return 'other';
      }
      if (ts.isElementAccessExpression(u)) {
        const baseKind = classifyBuiltExpr(u.expression);
        const prop = getStaticPropName(u.argumentExpression);
        if (baseKind === 'global' && prop && BROWSER_ROOT_NAMES.has(prop)) return 'browser';
        if (baseKind === 'browser' && prop === 'bookmarks') return 'bookmarks';
        return 'other';
      }
      return 'other';
    }

    function bindPatternInScope(pattern, kind, currentScope) {
      if (!ts.isObjectBindingPattern(pattern)) return;
      for (const el of pattern.elements) {
        if (el.dotDotDotToken) {
          if (kind === 'browser' || kind === 'bookmarks') {
            violations.push(`${rel}: forbidden compiled ${kind} rest destructuring`);
          }
          if (ts.isIdentifier(el.name)) currentScope.set(el.name.text, 'other');
          continue;
        }
        const prop = getBindingPropName(el);
        let childKind = 'other';

        if (kind === 'global' && prop && BROWSER_ROOT_NAMES.has(prop)) {
          childKind = 'browser';
        } else if (kind === 'browser' && prop === 'bookmarks') {
          childKind = 'bookmarks';
        } else if (kind === 'bookmarks') {
          if (!prop || FORBIDDEN_WRITE_PROPS.has(prop)) {
            violations.push(`${rel}: forbidden compiled bookmarks destructuring "${prop ?? 'computed'}"`);
          }
        }

        // If binding element itself has a default initializer (e.g. `{ c = chrome }`), inherit if browser/bookmarks
        if (el.initializer) {
          const defKind = classifyBuiltExpr(el.initializer);
          if (defKind === 'browser' || defKind === 'bookmarks') {
            childKind = defKind;
          }
        }

        if (ts.isIdentifier(el.name)) {
          currentScope.set(el.name.text, childKind);
        } else if (ts.isObjectBindingPattern(el.name)) {
          bindPatternInScope(el.name, childKind, currentScope);
        }
      }
    }

    function visit(n) {
      const createsScope = ts.isFunctionLike(n) || ts.isBlock(n);
      if (createsScope) {
        const nextScope = new Map();
        if (ts.isFunctionLike(n) && n.parameters) {
          for (const p of n.parameters) {
            const pKind = p.initializer ? classifyBuiltExpr(p.initializer) : 'other';
            if (ts.isIdentifier(p.name)) {
              nextScope.set(p.name.text, pKind);
            } else if (ts.isObjectBindingPattern(p.name)) {
              bindPatternInScope(p.name, pKind, nextScope);
            }
          }
        }
        scopes.push(nextScope);
      }

      const curScope = scopes[scopes.length - 1];

      if (ts.isVariableDeclaration(n)) {
        const initKind = n.initializer ? classifyBuiltExpr(n.initializer) : 'other';
        if (ts.isIdentifier(n.name)) {
          curScope.set(n.name.text, initKind);
        } else if (ts.isObjectBindingPattern(n.name)) {
          bindPatternInScope(n.name, initKind, curScope);
        }
      }

      // Convergent check on compiled browser-root expressions: forbid standalone value propagation
      // (blocks default params `= chrome`, binding defaults, destructuring assignments `({ bookmarks } = chrome)`, etc.)
      if (classifyBuiltExpr(n) === 'browser') {
        const outer = climbWrappers(n);
        const parent = outer.parent;
        const isDirectStaticNs =
          parent &&
          ts.isPropertyAccessExpression(parent) &&
          parent.expression === outer &&
          ALLOWED_BUILT_CHROME_NS.has(parent.name.text);

        if (!isDirectStaticNs) {
          // Ignore the inner `chrome` inside `globalThis.chrome` (already represented by outer)
          const isInnerOfBrowserExpr =
            parent && ts.isPropertyAccessExpression(parent) && parent.name === outer;
          if (!isInnerOfBrowserExpr) {
            violations.push(`${rel}: forbidden compiled standalone chrome/browser root value propagation`);
          }
        }
      }

      // Reuse shared global assignment destructuring check in Layer 3 compiled output
      for (const hit of findGlobalAssignmentDestructuringViolations(n, (e) => classifyBuiltExpr(e) === 'global')) {
        violations.push(`${rel}: ${hit.message}`);
      }

      if (ts.isPropertyAccessExpression(n) && classifyBuiltExpr(n.expression) === 'bookmarks') {
        if (FORBIDDEN_WRITE_PROPS.has(n.name.text)) {
          violations.push(`${rel}: forbidden compiled bookmarks write property ".${n.name.text}"`);
        }
      }

      if (ts.isElementAccessExpression(n) && classifyBuiltExpr(n.expression) === 'bookmarks') {
        const prop = getStaticPropName(n.argumentExpression);
        if (!prop || FORBIDDEN_WRITE_PROPS.has(prop)) {
          violations.push(`${rel}: forbidden compiled bookmarks bracket access "${prop ?? 'computed'}"`);
        }
      }

      ts.forEachChild(n, visit);

      if (createsScope) {
        scopes.pop();
      }
    }

    visit(sf);
  }

  return violations;
}

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (SOURCE_EXTS.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

export function runReadOnlyCheck(rootDir = process.cwd()) {
  const allViolations = [];
  let scannedCount = 0;

  for (const dirName of PRODUCTION_DIRS) {
    const files = walkFiles(path.join(rootDir, dirName));
    for (const file of files) {
      const rel = normalizeRel(file, rootDir);
      const text = fs.readFileSync(file, 'utf8');
      scannedCount += 1;
      allViolations.push(...scanSourceForBookmarkViolations(rel, text));
    }
  }

  if (scannedCount === 0) {
    allViolations.push('Zero production source files scanned — check working directory or PRODUCTION_DIRS.');
  }

  return { scannedCount, violations: allViolations };
}

if (isDirectCliExecution(import.meta.url, process.argv[1])) {
  const { scannedCount, violations } = runReadOnlyCheck(process.cwd());
  if (violations.length > 0) {
    console.error(`[check:readonly] FAILED (${violations.length} violation(s) across ${scannedCount} files):`);
    for (const v of violations) console.error(`  - ${v}`);
    process.exit(1);
  }
  console.log(`[check:readonly] OK — scanned ${scannedCount} production source/public files across entrypoints/, src/, public/.`);
}
