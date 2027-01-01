/**
 * Molten renderer (Agents Window) 注入 — Cursor 3.26.16+
 *
 * 3.26.16 起 Cursor 随包带 `molten/` (Agents Window 的第二种渲染层), 由服务端 Statsig gate
 * `molten_agents_window` 决定 (本地镜像 cursor.agentsWindow.gateMirror): gate 为真 / Beta 选 molten 时
 * Agent Window 加载 `molten/dist/renderer/index.html` (+ assets/<entry>.js), 不再加载
 * `workbench.glass.main.js`。我们的 renderer hook 只注入了 workbench.desktop/glass, 所以 molten 下
 * 左下角 BYOK 开关、模型选择器刷新按钮、EventSource 全部不存在。
 *
 * 本模块做三件事 (全部只改 molten 自己的文件, 不依赖 hash 文件名):
 *   1. hook: 在 index.html 引用的 module entry (assets/document-*.js, 3.30.14 前为 index-*.js)
 *      最前面 prepend buildHookPayload(true, 'molten') — 与 workbench hook 同一份 payload;
 *      molten 渲染层没有 ConnectRPC 客户端, label='molten' → _isGlassWindow=false, 不启用 renderer 层 RPC 路由。
 *   2. CSP: index.html 的 connect-src 追加 http://127.0.0.1:* http://localhost:* —
 *      molten 的 CSP 原本只放行 'self' ws: blob: cursor-rpc-devtools: datadog, fetch/EventSource
 *      到本地 BYOK server 会被拦 (实测 "Failed to fetch")。
 *   3. 模型刷新桥: molten 没有 aiService.refreshDefaultModels (captureAiServiceRef 无处可改)。
 *      在 startup-shared-*.js (含 name:"models.catalog") 末尾追加
 *      globalThis.__byokMoltenRefreshModels = () => Promise.resolve(<refreshFn>()).then(() => "molten"),
 *      供 hook 的 __byokRefreshModels 调用。定位使用 acorn + acorn-walk 完整 AST 校验
 *      含 `.refreshModels()` 调用的唯一模块顶层 0 参刷新函数 (3.31–3.36 为 `b2.ingest(await y2().refreshModels())`,
 *      3.37.7+ 演进为 `let e=i4t(await a4().refreshModels());e!==void 0&&await e`, 直接调用顶层函数可无感兼容),
 *      3.31 以下没有 models.catalog → 跳过 (只缺少刷新按钮的功能, UI 照常注入)。
 *
 * 版本锚点 (本地 app 实测):
 *   glass-sidebar-footer  3.26.16+ (molten DOM)
 *   menu-filter-input     3.30.14+
 *   models.catalog        3.31.15+
 * 没有 checksum / 签名校验 (product.json checksums 只覆盖 workbench 文件)。
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import { dirname, join, basename } from 'path';
import * as acorn from 'acorn';
import * as walk from 'acorn-walk';
import { createBackup } from './backup.js';
import { buildHookPayload, HOOK_PAYLOAD_REV } from './patch-inject.js';
import {
  buildNodeHttp11RouterPayload,
  isNodeHttp11RouterPatched,
  stripLegacyRouterPayload,
} from './node-http11-router.js';
import {
  buildMoltenServerSupervisorPayload,
  isMoltenServerSupervisorPatched,
  stripLegacySupervisorPayload,
} from './molten-server-supervisor.js';

const TAG = 'molten';
const HOOK_SOURCE_MARKER = 'CURSOR-BYOK-HOOK-START';
const ENTRY_RE = /<script[^>]*\btype="module"[^>]*\bsrc="\.\/([^"]+\.js)"/;
const CSP_CONNECT_RE = /(connect-src[^;"]*)/;
const CSP_FRAME_RE = /(frame-src[^;"]*)/;
const CSP_LOCAL = 'http://127.0.0.1:*';
const CSP_EXTRA = ' http://127.0.0.1:* http://localhost:*';
const REFRESH_MARKER = '/* BYOK-MOLTEN-REFRESH */';

// ── molten engine (模型列表 / Agent 请求的实际发起进程) ──
// host.cjs 以 utilityProcess.fork 拉起 engine: 3.30.14+ 入口是 engine-entry.cjs (require ./engine.cjs),
// 3.26.16–3.28.7 直接 fork engine.cjs。engine 的 connect 客户端由 httpCompatibility 决定走 HTTP/2 (默认 "http2")
// 还是 HTTP/1.1 —— HTTP/2 走 node:http2 sessionManager, 现有 http/https.request 路由拦截不到。所以:
//   1. 在 engine 入口注入 node-http11-router (http/https.request 白名单路由, 与 always-local/agent-host 同款;
//      interceptFetch: true — engine 的账户信息 REST (Kn/Hn -> globalThis.fetch, 如 /auth/full_stripe_profile、
//      /auth/has_valid_payment_method) 走 undici, http.request 路由拦不到, 需要 fetch 层重写);
//   2. 用 acorn + acorn-walk 定位 engine.cjs 中唯一的无参 backendHttpVersion 函数 (通过比较 "http2" 在 "2"/"1.1"
//      之间选择), 将其返回值改写为恒 "1.1", 让 ConnectRPC 工厂走 HTTP/1.1 (node:http/https.request → 被 router 接住)。
//      使用完整 AST 而非正则, 不受左侧表达式形态变化影响 (3.26–3.35 标识符、3.36+ 函数调用、未来属性访问/逻辑组合/
//      if-return/箭头函数均可识别), 0 或多处命中时 fail-closed 抛错而非静默跳过。
// 注: httpCompatibility 设置默认 "http2" 且构造时会 setHttpCompatibility("http2"), 所以要从判定函数下手,
//     不能只改初始字面量。
export const MOLTEN_ENGINE_ROUTER_MARKER = '__byokMoltenEngineRouter';
const ENGINE_HTTP11_MARKER = 'BYOK-MOLTEN-HTTP11';

function parseJs(source, sourceType, label) {
  try {
    return acorn.parse(source, { ecmaVersion: 'latest', sourceType, allowHashBang: true });
  }
  catch (error) {
    throw new Error(`${label} JavaScript parse failed: ${error.message}`);
  }
}

function unwrapExpr(node) {
  while (node && (node.type === 'ParenthesizedExpression' || node.type === 'ChainExpression')) {
    node = node.expression;
  }
  return node;
}

function isStringLiteral(node, expected) {
  const n = unwrapExpr(node);
  return n?.type === 'Literal' && n.value === expected;
}

function isHttpVersionPair(a, b) {
  return (isStringLiteral(a, '2') && isStringLiteral(b, '1.1'))
    || (isStringLiteral(a, '1.1') && isStringLiteral(b, '2'));
}

/** 递归校验条件表达式中包含与字符串字面量 "http2" 的等值/不等值比较 */
function hasHttp2Compare(expr) {
  const n = unwrapExpr(expr);
  if (!n) return false;
  if (n.type === 'BinaryExpression') {
    if (n.operator !== '===' && n.operator !== '==' && n.operator !== '!==' && n.operator !== '!=') return false;
    const leftIs = isStringLiteral(n.left, 'http2');
    const rightIs = isStringLiteral(n.right, 'http2');
    return leftIs !== rightIs;
  }
  if (n.type === 'UnaryExpression' && n.operator === '!') {
    return hasHttp2Compare(n.argument);
  }
  if (n.type === 'LogicalExpression' && (n.operator === '&&' || n.operator === '||')) {
    return hasHttp2Compare(n.left) || hasHttp2Compare(n.right);
  }
  return false;
}

function extractSingleReturnArg(stmt) {
  if (!stmt) return null;
  if (stmt.type === 'ReturnStatement') return stmt.argument;
  if (stmt.type === 'BlockStatement' && stmt.body.length === 1 && stmt.body[0].type === 'ReturnStatement') {
    return stmt.body[0].argument;
  }
  return null;
}

/**
 * 校验函数 AST 节点是否为无参 backendHttpVersion 判定函数。
 * 支持:
 *   - `function f(){ return <cond("http2")> ? "2" : "1.1" }` (含箭头函数/函数表达式/反向操作数)
 *   - `function f(){ if (<cond("http2")>) return "2"; return "1.1" }` (含 if/else)
 */
function matchHttp11Function(fnNode, source) {
  if (!fnNode || fnNode.params?.length !== 0 || fnNode.async || fnNode.generator) return null;
  const fnName = fnNode.id?.type === 'Identifier' ? fnNode.id.name : null;

  // 1. 简写箭头函数: () => <cond> ? "2" : "1.1"
  if (fnNode.type === 'ArrowFunctionExpression' && fnNode.body.type !== 'BlockStatement') {
    const expr = unwrapExpr(fnNode.body);
    if (expr?.type === 'ConditionalExpression' && hasHttp2Compare(expr.test) && isHttpVersionPair(expr.consequent, expr.alternate)) {
      return {
        fnType: fnNode.type,
        fnName,
        fnStart: fnNode.start,
        fnEnd: fnNode.end,
        replaceStart: expr.start,
        replaceEnd: expr.end,
        replacement: `/* ${ENGINE_HTTP11_MARKER} */"1.1"`,
        kind: 'arrow-conditional',
        preview: source.slice(fnNode.start, fnNode.end),
      };
    }
    return null;
  }

  if (fnNode.body?.type !== 'BlockStatement') return null;
  const stmts = fnNode.body.body;

  // 2. 单语句 return <cond> ? "2" : "1.1"
  if (stmts.length === 1 && stmts[0].type === 'ReturnStatement') {
    const arg = unwrapExpr(stmts[0].argument);
    if (arg?.type === 'ConditionalExpression' && hasHttp2Compare(arg.test) && isHttpVersionPair(arg.consequent, arg.alternate)) {
      return {
        fnType: fnNode.type,
        fnName,
        fnStart: fnNode.start,
        fnEnd: fnNode.end,
        replaceStart: arg.start,
        replaceEnd: arg.end,
        replacement: `/* ${ENGINE_HTTP11_MARKER} */"1.1"`,
        kind: 'return-conditional',
        preview: source.slice(fnNode.start, fnNode.end),
      };
    }
    return null;
  }

  // 3. 单语句 if (<cond>) return "2"; else return "1.1";
  if (stmts.length === 1 && stmts[0].type === 'IfStatement' && stmts[0].alternate) {
    const cArg = extractSingleReturnArg(stmts[0].consequent);
    const aArg = extractSingleReturnArg(stmts[0].alternate);
    if (hasHttp2Compare(stmts[0].test) && isHttpVersionPair(cArg, aArg)) {
      return {
        fnType: fnNode.type,
        fnName,
        fnStart: fnNode.start,
        fnEnd: fnNode.end,
        replaceStart: fnNode.body.start,
        replaceEnd: fnNode.body.end,
        replacement: `{return /* ${ENGINE_HTTP11_MARKER} */"1.1"}`,
        kind: 'if-else-return',
        preview: source.slice(fnNode.start, fnNode.end),
      };
    }
    return null;
  }

  // 4. 双语句 if (<cond>) return "2"; return "1.1";
  if (stmts.length === 2 && stmts[0].type === 'IfStatement' && !stmts[0].alternate && stmts[1].type === 'ReturnStatement') {
    const cArg = extractSingleReturnArg(stmts[0].consequent);
    const aArg = stmts[1].argument;
    if (hasHttp2Compare(stmts[0].test) && isHttpVersionPair(cArg, aArg)) {
      return {
        fnType: fnNode.type,
        fnName,
        fnStart: fnNode.start,
        fnEnd: fnNode.end,
        replaceStart: fnNode.body.start,
        replaceEnd: fnNode.body.end,
        replacement: `{return /* ${ENGINE_HTTP11_MARKER} */"1.1"}`,
        kind: 'if-return',
        preview: source.slice(fnNode.start, fnNode.end),
      };
    }
  }

  return null;
}

/**
 * 通过完整 AST 定位 engine.cjs 中唯一的 backendHttpVersion 判定函数。
 * 0 处或多处命中均抛错 (fail closed)。
 */
export function locateMoltenHttp11Target(source, label = 'engine.cjs') {
  const ast = parseJs(source, 'script', label);
  const matches = [];
  const visit = (node) => {
    const m = matchHttp11Function(node, source);
    if (m) matches.push(m);
  };
  walk.simple(ast, {
    FunctionDeclaration: visit,
    FunctionExpression: visit,
    ArrowFunctionExpression: visit,
  });

  if (matches.length === 0) {
    throw new Error(`${label}: backend HTTP version function not found (AST shape changed; installer needs update)`);
  }
  if (matches.length > 1) {
    throw new Error(`${label}: ambiguous backend HTTP version functions (${matches.length} AST matches; installer needs update)`);
  }
  return matches[0];
}

/**
 * 将 engine.cjs 的 backendHttpVersion 改写为恒返回 "1.1", 并对改写后的函数做 AST 复验。
 * @returns {{ source: string, changed: boolean, target?: object }}
 */
export function forceMoltenEngineHttp11(source, label = 'engine.cjs') {
  if (source.includes(ENGINE_HTTP11_MARKER)) return { source, changed: false };
  const target = locateMoltenHttp11Target(source, label);
  const out = source.slice(0, target.replaceStart) + target.replacement + source.slice(target.replaceEnd);

  // 局部 AST 复验: 解析改写后的整个函数并确认其恒返回字面量 "1.1"
  const delta = target.replacement.length - (target.replaceEnd - target.replaceStart);
  const patchedFnSrc = out.slice(target.fnStart, target.fnEnd + delta);
  const wrapped = target.fnType === 'FunctionDeclaration' ? patchedFnSrc : `(${patchedFnSrc})`;
  const verifyAst = parseJs(wrapped, 'script', `${label} (http11 patched)`);
  const stmt = verifyAst.body[0];
  const fnNode = target.fnType === 'FunctionDeclaration' ? stmt : stmt?.expression;
  const retExpr = fnNode?.type === 'ArrowFunctionExpression' && fnNode.body.type !== 'BlockStatement'
    ? fnNode.body
    : extractSingleReturnArg(fnNode?.body);
  if (!isStringLiteral(retExpr, '1.1')) {
    throw new Error(`${label}: patched HTTP/1.1 function AST verification failed`);
  }
  return { source: out, changed: true, target };
}

/**
 * 通过完整 AST 在含 models.catalog 的 startup-shared-*.js 中定位唯一调用 `.refreshModels()` 的
 * 模块顶层 0 参刷新函数 (如 3.36.19 `async function f1t(){b2.ingest(await y2().refreshModels())}`,
 * 3.37.7 `async function u4t(){let e=i4t(await a4().refreshModels());e!==void 0&&await e}`)。
 * 直接桥接该顶层函数可保留官方后续的 ingest / models.window 分支, 不依赖其内部消费写法。
 * 0 处或多处命中均抛错 (fail closed)。
 */
export function locateMoltenRefreshTarget(source, label = 'startup-shared.js') {
  const ast = parseJs(source, 'module', label);
  const byName = new Map();

  walk.ancestor(ast, {
    CallExpression(node, _state, ancestors) {
      const callee = node.callee;
      if (
        callee?.type !== 'MemberExpression'
        || callee.computed
        || callee.property?.type !== 'Identifier'
        || callee.property.name !== 'refreshModels'
        || node.arguments.length !== 0
      ) {
        return;
      }

      const enclosingFns = ancestors.filter(
        a => a.type === 'FunctionDeclaration' || a.type === 'FunctionExpression' || a.type === 'ArrowFunctionExpression',
      );
      if (enclosingFns.length !== 1) return;
      const fn = enclosingFns[0];
      if (fn.params?.length !== 0 || fn.generator) return;

      // 必须是 Program 的直接顶层声明 (FunctionDeclaration 或 const/let/var fn = ...), 才可在模块末尾安全调用
      const topStmt = ancestors[1];
      let fnName = null;
      if (topStmt === fn && fn.type === 'FunctionDeclaration' && fn.id?.type === 'Identifier') {
        fnName = fn.id.name;
      } else if (topStmt?.type === 'VariableDeclaration') {
        const decl = ancestors.find(a => a.type === 'VariableDeclarator');
        if (decl && decl.init === fn && decl.id?.type === 'Identifier') {
          fnName = decl.id.name;
        }
      }
      if (!fnName) return;

      if (!byName.has(fnName)) {
        byName.set(fnName, {
          fnName,
          start: topStmt.start,
          end: topStmt.end,
          preview: source.slice(topStmt.start, Math.min(topStmt.end, topStmt.start + 160)),
        });
      }
    },
  });

  const matches = [...byName.values()];
  if (matches.length === 0) {
    throw new Error(`${label}: top-level models.catalog refresh function calling .refreshModels() not found (AST shape changed; installer needs update)`);
  }
  if (matches.length > 1) {
    throw new Error(`${label}: ambiguous models.catalog refresh functions (${matches.length} AST matches; installer needs update)`);
  }
  return matches[0];
}

/** molten entry 是否已注入当前修订号的 hook (molten 没有 __byokWrapTransport call site, 不能复用 isInjectPatched) */
export function isMoltenHookCurrent(code) {
  return code.slice(0, 200000).includes(HOOK_PAYLOAD_REV) && code.includes(HOOK_SOURCE_MARKER);
}

/** 从 index.html 找 module entry 的绝对路径; 找不到返回 null */
export function findMoltenEntryPath(paths, html) {
  const source = html ?? (existsSync(paths.moltenRendererIndex) ? readFileSync(paths.moltenRendererIndex, 'utf-8') : '');
  if (!source) return null;
  const m = source.match(ENTRY_RE);
  if (!m) return null;
  const entryPath = join(dirname(paths.moltenRendererIndex), m[1]);
  return existsSync(entryPath) ? entryPath : null;
}

/** 在 CSP connect-src 与 frame-src 后追加本地 BYOK server 放行 (幂等) */
function patchMoltenCsp(html) {
  const cm = html.match(CSP_CONNECT_RE);
  if (!cm) return { html, changed: false, missing: true };
  let next = html;
  let changed = false;
  if (!cm[1].includes(CSP_LOCAL)) {
    next = next.replace(CSP_CONNECT_RE, full => full + CSP_EXTRA);
    changed = true;
  }
  const fm = next.match(CSP_FRAME_RE);
  if (fm && !fm[1].includes(CSP_LOCAL)) {
    next = next.replace(CSP_FRAME_RE, full => full + CSP_EXTRA);
    changed = true;
  }
  return { html: next, changed, hasFrameSrc: !!fm };
}

/**
 * 找含 models.catalog 的 startup-shared-*.js (不做全文件 AST 解析; 需要定位刷新调用点时再调 locateMoltenRefreshTarget)
 * @returns {{ path: string, source: string, patched: boolean } | null}
 */
export function findMoltenCatalogChunk(paths) {
  if (!existsSync(paths.moltenRendererAssetsDir)) return null;
  let files;
  try { files = readdirSync(paths.moltenRendererAssetsDir); } catch { return null; }
  for (const f of files) {
    if (!f.startsWith('startup-shared-') || !f.endsWith('.js')) continue;
    const p = join(paths.moltenRendererAssetsDir, f);
    let source;
    try { source = readFileSync(p, 'utf-8'); } catch { continue; }
    if (!source.includes('models.catalog')) continue;
    return { path: p, source, patched: source.includes(REFRESH_MARKER) };
  }
  return null;
}

/**
 * 找 molten 的模型目录刷新 chunk 并用 AST 解析出顶层刷新函数。
 * @returns {{ path: string, source: string, fnName?: string, patched: boolean } | null}
 */
export function findMoltenRefreshChunk(paths) {
  const chunk = findMoltenCatalogChunk(paths);
  if (!chunk) return null;
  if (chunk.patched) return chunk;
  const target = locateMoltenRefreshTarget(chunk.source, basename(chunk.path));
  return { ...chunk, ...target };
}

function buildRefreshSnippet(fnName) {
  const snippet = `\n${REFRESH_MARKER}\nglobalThis.__byokMoltenRefreshModels=function(){try{return Promise.resolve(${fnName}()).then(function(){return"molten"})}catch(e){console.warn("[BYOK] molten refreshModels threw:",e&&e.message||e);return"error"}};\n`;
  parseJs(snippet, 'module', 'molten refresh bridge snippet');
  return snippet;
}

/** engine 入口: 3.30.14+ 是 engine-entry.cjs, 3.26.16–3.28.7 直接是 engine.cjs */
export function getMoltenEngineEntryPath(paths) {
  if (paths.moltenEngineEntry && existsSync(paths.moltenEngineEntry)) return paths.moltenEngineEntry;
  if (paths.moltenEngineJs && existsSync(paths.moltenEngineJs)) return paths.moltenEngineJs;
  return null;
}

/** 保留文件头的 "use strict"; 指令, 在其后插入 router payload */
function insertAfterUseStrict(source, payload) {
  if (source.startsWith('"use strict";')) {
    return source.replace(/^"use strict";/, m => m + payload);
  }
  return payload + source;
}

/**
 * molten engine 补丁状态: router 是否注入 + 是否已强制 HTTP/1.1。
 * verifyAnchors=true (ccursor check): 未打补丁时执行完整 AST 干跑定位并带回详情/错误。
 */
export function inspectMoltenEnginePatch(paths, { verifyAnchors = false } = {}) {
  const entryPath = getMoltenEngineEntryPath(paths);
  const result = {
    present: !!entryPath,
    entryPath,
    router: false,
    supervisor: false,
    http11: false,
    http11Anchor: false,
    http11Detail: null,
    http11Error: null,
  };
  if (!entryPath) return result;
  try {
    const entry = readFileSync(entryPath, 'utf-8');
    result.router = isNodeHttp11RouterPatched(entry, MOLTEN_ENGINE_ROUTER_MARKER, { requireFetch: true });
    result.supervisor = isMoltenServerSupervisorPatched(entry);
  } catch {}
  const enginePath = paths.moltenEngineJs;
  if (enginePath && existsSync(enginePath)) {
    try {
      const src = readFileSync(enginePath, 'utf-8');
      result.http11 = src.includes(ENGINE_HTTP11_MARKER);
      if (result.http11) {
        result.http11Anchor = true;
      } else if (verifyAnchors) {
        try {
          const target = locateMoltenHttp11Target(src, basename(enginePath));
          result.http11Anchor = true;
          result.http11Detail = target.fnName ? `${target.fnName}() [${target.kind}]` : target.kind;
        }
        catch (error) {
          result.http11Anchor = false;
          result.http11Error = error.message;
        }
      }
    } catch {}
  }
  return result;
}

export function patchMoltenEngine(paths, log) {
  const entryPath = getMoltenEngineEntryPath(paths);
  if (!entryPath) {
    log?.('[molten] engine not found — skipping engine routing patch');
    return;
  }
  const router = buildNodeHttp11RouterPayload({
    guardMarker: MOLTEN_ENGINE_ROUTER_MARKER,
    processLabel: 'molten-engine',
    // engine 是 utilityProcess, 没有 VSCODE_PROCESS_TITLE; 按共享进程处理 (不带窗口号)
    sharedProcess: true,
    // 账户信息 REST (Kn/Hn -> fetch) 走 undici, 需 fetch 层重写
    interceptFetch: true,
  });

  // 1. engine 入口注入 HTTP/1.1 白名单 router (含 fetch 层 REST 重写) + 裸 Molten 独立 Server 守护/接管
  let entry = stripLegacySupervisorPayload(stripLegacyRouterPayload(readFileSync(entryPath, 'utf-8')));
  const routerAlready = isNodeHttp11RouterPatched(entry, MOLTEN_ENGINE_ROUTER_MARKER, { requireFetch: true });
  const supervisorAlready = isMoltenServerSupervisorPatched(entry);
  if (routerAlready && supervisorAlready) {
    log?.(`[molten] engine router + standalone server supervisor already injected (${basename(entryPath)})`);
  } else {
    const payloads = [];
    if (!routerAlready) payloads.push(router);
    if (!supervisorAlready) payloads.push(buildMoltenServerSupervisorPayload());
    entry = insertAfterUseStrict(entry, payloads.join(''));
    createBackup(entryPath, TAG, log);
    writeFileSync(entryPath, entry);
    if (!routerAlready)
      log?.(`  Molten engine HTTP/1.1 router injected (http.request + fetch): ${basename(entryPath)}`);
    if (!supervisorAlready)
      log?.(`  Molten engine standalone BYOK supervisor injected (bare Agent Window takeover): ${basename(entryPath)}`);
  }

  // 2. 强制 engine connect transport 走 HTTP/1.1 (AST 定位唯一 backendHttpVersion 函数, 失配时 fail-closed)
  const enginePath = paths.moltenEngineJs;
  if (!enginePath || !existsSync(enginePath)) {
    log?.('[molten] engine.cjs not found — http version not patched');
    return;
  }
  const engine = readFileSync(enginePath, 'utf-8');
  const res = forceMoltenEngineHttp11(engine, basename(enginePath));
  if (!res.changed) {
    log?.(`[molten] engine http1.1 already forced (${basename(enginePath)})`);
    return;
  }
  createBackup(enginePath, TAG, log);
  writeFileSync(enginePath, res.source);
  const fnDesc = res.target?.fnName ? `${res.target.fnName}()` : res.target?.kind;
  log?.(`  Molten engine http1.1 forced (AST validated, ${fnDesc}): ${basename(enginePath)}`);
}

/** 汇总 molten 补丁状态 (供 status / check / install 复用) */
export function inspectMoltenPatch(paths, { verifyAnchors = false } = {}) {
  const result = {
    present: !!paths.hasMolten,
    hook: false,
    csp: false,
    refreshCatalogPresent: false,
    refreshAnchor: false,
    refresh: false,
    refreshDetail: null,
    refreshError: null,
    enginePresent: false,
    engineRouter: false,
    engineSupervisor: false,
    engineHttp11: false,
    engineHttp11Anchor: false,
    engineHttp11Detail: null,
    engineHttp11Error: null,
  };
  if (!result.present || !existsSync(paths.moltenRendererIndex)) {
    result.present = false;
    return result;
  }
  const html = readFileSync(paths.moltenRendererIndex, 'utf-8');
  const cspState = patchMoltenCsp(html);
  result.csp = !cspState.missing && !cspState.changed;
  const entryPath = findMoltenEntryPath(paths, html);
  if (entryPath) {
    try { result.hook = isMoltenHookCurrent(readFileSync(entryPath, 'utf-8')); } catch {}
  }
  const chunk = findMoltenCatalogChunk(paths);
  result.refreshCatalogPresent = !!chunk;
  result.refresh = !!(chunk && chunk.patched);
  if (chunk) {
    if (chunk.patched || !verifyAnchors) {
      result.refreshAnchor = true;
    } else {
      try {
        const target = locateMoltenRefreshTarget(chunk.source, basename(chunk.path));
        result.refreshAnchor = true;
        result.refreshDetail = `${target.fnName}()`;
      }
      catch (error) {
        result.refreshAnchor = false;
        result.refreshError = error.message;
      }
    }
  }
  const engine = inspectMoltenEnginePatch(paths, { verifyAnchors });
  result.enginePresent = engine.present;
  result.engineRouter = engine.router;
  result.engineSupervisor = engine.supervisor;
  result.engineHttp11 = engine.http11;
  result.engineHttp11Anchor = engine.http11Anchor;
  result.engineHttp11Detail = engine.http11Detail;
  result.engineHttp11Error = engine.http11Error;
  return result;
}

/** 是否已完整打上 molten 补丁 (无 molten 的旧版视为已打) */
export function isMoltenPatched(paths) {
  const r = inspectMoltenPatch(paths);
  if (!r.present) return true;
  return r.hook && r.csp && (!r.refreshAnchor || r.refresh)
    && (!r.enginePresent || (r.engineRouter && r.engineSupervisor && r.engineHttp11));
}

/** uninstall / status 用: 所有可能带 [molten] 备份的文件 (index.html / entry / 刷新 chunk / engine) */
export function getMoltenBackupTargets(paths) {
  const targets = [];
  const add = (p) => { if (p && !targets.includes(p)) targets.push(p); };
  if (paths.moltenRendererIndex && existsSync(paths.moltenRendererIndex)) add(paths.moltenRendererIndex);
  const entry = findMoltenEntryPath(paths);
  if (entry) add(entry);
  if (paths.moltenEngineEntry && existsSync(paths.moltenEngineEntry)) add(paths.moltenEngineEntry);
  if (paths.moltenEngineJs && existsSync(paths.moltenEngineJs)) add(paths.moltenEngineJs);
  if (paths.moltenRendererAssetsDir && existsSync(paths.moltenRendererAssetsDir)) {
    let files = [];
    try { files = readdirSync(paths.moltenRendererAssetsDir); } catch {}
    for (const f of files) {
      const i = f.indexOf(`.backup-byok-${TAG}-`);
      if (i <= 0) continue;
      add(join(paths.moltenRendererAssetsDir, f.slice(0, i)));
    }
  }
  return targets;
}

export function patchMolten(paths, log) {
  if (!paths.hasMolten || !existsSync(paths.moltenRendererIndex)) {
    log?.('[molten] renderer not found (pre-3.26.16), skipping');
    return;
  }
  const indexHtml = readFileSync(paths.moltenRendererIndex, 'utf-8');

  // 1. module entry 最前面 prepend hook payload
  const entryPath = findMoltenEntryPath(paths, indexHtml);
  if (!entryPath) {
    log?.('[molten] WARNING: module entry <script type="module" src="./assets/..."> not found — skipping hook injection');
  } else {
    const entry = readFileSync(entryPath, 'utf-8');
    if (isMoltenHookCurrent(entry)) {
      log?.(`[molten] entry already patched: ${basename(entryPath)}`);
    } else if (entry.includes(HOOK_SOURCE_MARKER) || entry.includes('__byokWrapTransport')) {
      throw new Error(`molten entry partially patched: ${basename(entryPath)} — run "ccursor update"`);
    } else {
      const payload = buildHookPayload(true, 'molten');
      createBackup(entryPath, TAG, log);
      writeFileSync(entryPath, `/* ${HOOK_SOURCE_MARKER} */${payload}/* CURSOR-BYOK-HOOK-END */;${entry}`);
      log?.(`  Molten renderer hook injected: ${basename(entryPath)}`);
    }
  }

  // 2. index.html CSP connect-src & frame-src 放行本地 BYOK server (EventSource / fetch / 设置页 iframe)
  const csp = patchMoltenCsp(indexHtml);
  if (csp.missing) {
    log?.('[molten] WARNING: CSP connect-src not found — hook cannot reach local BYOK server');
  } else if (csp.changed) {
    createBackup(paths.moltenRendererIndex, TAG, log);
    writeFileSync(paths.moltenRendererIndex, csp.html);
    log?.(`  Molten CSP connect-src${csp.hasFrameSrc ? ' & frame-src' : ''} allows ${CSP_LOCAL} (BYOK server)`);
  } else {
    log?.('[molten] CSP connect-src & frame-src already allow local BYOK server');
  }

  // 3. 模型目录刷新桥 (startup-shared chunk, AST 定位唯一顶层刷新函数)
  const chunk = findMoltenRefreshChunk(paths);
  if (!chunk) {
    log?.('[molten] model refresh catalog chunk not present (pre-3.31) — skipped');
  } else if (chunk.patched) {
    log?.(`[molten] refresh bridge already present: ${basename(chunk.path)}`);
  } else {
    createBackup(chunk.path, TAG, log);
    writeFileSync(chunk.path, chunk.source + buildRefreshSnippet(chunk.fnName));
    log?.(`  Molten model refresh bridge injected (AST validated): ${basename(chunk.path)} (${chunk.fnName}())`);
  }

  // 4. engine 进程路由 (模型列表/Agent 请求直连 api2/api5 的 connect 客户端在 molten engine 里)
  patchMoltenEngine(paths, log);
}
