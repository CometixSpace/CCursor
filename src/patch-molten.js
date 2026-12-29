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
 *      globalThis.__byokMoltenRefreshModels = () => wS().refreshModels().then(r => TS.ingest(r)),
 *      供 hook 的 __byokRefreshModels 调用。锚点:
 *        <TS>.ingest(await <WS>().refreshModels())   (3.34.23: CA/SA, 3.35.11: TS/wS 均命中)
 *      3.32.25 以下没有 models.catalog → 跳过 (只缺少刷新按钮的功能, UI 照常注入)。
 *
 * 版本锚点 (本地 app 实测):
 *   glass-sidebar-footer  3.26.16+ (molten DOM)
 *   menu-filter-input     3.30.14+
 *   models.catalog        3.32.25+
 * 没有 checksum / 签名校验 (product.json checksums 只覆盖 workbench 文件)。
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import { dirname, join, basename } from 'path';
import { createBackup } from './backup.js';
import { buildHookPayload, HOOK_PAYLOAD_REV } from './patch-inject.js';
import {
  buildNodeHttp11RouterPayload,
  isNodeHttp11RouterPatched,
  stripLegacyRouterPayload,
} from './node-http11-router.js';

const TAG = 'molten';
const HOOK_SOURCE_MARKER = 'CURSOR-BYOK-HOOK-START';
const ENTRY_RE = /<script[^>]*\btype="module"[^>]*\bsrc="\.\/([^"]+\.js)"/;
const CSP_CONNECT_RE = /(connect-src[^;"]*)/;
const CSP_LOCAL = 'http://127.0.0.1:*';
const CSP_EXTRA = ' http://127.0.0.1:* http://localhost:*';
const REFRESH_MARKER = '/* BYOK-MOLTEN-REFRESH */';
const REFRESH_ANCHOR_RE = /([A-Za-z_$][\w$]*)\.ingest\(await\s+([A-Za-z_$][\w$]*)\(\)\.refreshModels\(\)\)/;

// ── molten engine (模型列表 / Agent 请求的实际发起进程) ──
// host.cjs 以 utilityProcess.fork 拉起 engine: 3.30.14+ 入口是 engine-entry.cjs (require ./engine.cjs),
// 3.26.16–3.28.7 直接 fork engine.cjs。engine 的 connect 客户端由 httpCompatibility 决定走 HTTP/2 (默认 "http2")
// 还是 HTTP/1.1 —— HTTP/2 走 node:http2 sessionManager, 现有 http/https.request 路由拦截不到。所以:
//   1. 在 engine 入口注入 node-http11-router (http/https.request 白名单路由, 与 always-local/agent-host 同款;
//      interceptFetch: true — engine 的账户信息 REST (Hn -> globalThis.fetch, 如 /auth/full_stripe_profile、
//      /auth/has_valid_payment_method) 走 undici, http.request 路由拦不到, 需要 fetch 层重写);
//   2. 把 engine.cjs 里 backend http 版本判定 `X==="http2"?"2":"1.1"` 改成恒 `"1.1"`, 让 hd() 选 connect-node
//      的 HTTP/1.1 客户端 (xxe → node:http/https.request → 被 router 接住)。
//      锚点三元表达式各版本恰好出现 1 次, 变量名随版本变但结构不变:
//        3.26.16–3.35.11: `eZt==="http2"?"2":"1.1"` (标识符)
//        3.36.4+:         `C8e()==="http2"?"2":"1.1"` (C8e() = Wl.mode==="http2"&&Wl.sessionHttp2Disabled?"http1.1":Wl.mode, 函数调用)
//      所以正则同时接受 标识符 / 标识符() 两种左侧形态。
// 注: httpCompatibility 设置默认 "http2" 且构造时会 setHttpCompatibility("http2"), 所以要从判定函数下手,
//     不能只改初始字面量。
export const MOLTEN_ENGINE_ROUTER_MARKER = '__byokMoltenEngineRouter';
const ENGINE_HTTP11_MARKER = 'BYOK-MOLTEN-HTTP11';
const ENGINE_HTTP11_RE = /[A-Za-z_$][\w$]*(?:\(\))?==="http2"\?"2":"1\.1"/;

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

/** 在 CSP connect-src 后追加本地 BYOK server 放行 (幂等) */
function patchMoltenCsp(html) {
  const m = html.match(CSP_CONNECT_RE);
  if (!m) return { html, changed: false, missing: true };
  if (m[1].includes(CSP_LOCAL)) return { html, changed: false };
  const next = html.replace(CSP_CONNECT_RE, full => full + CSP_EXTRA);
  return { html: next, changed: true };
}

/**
 * 找 molten 的模型目录刷新 chunk (startup-shared-*.js 里含 models.catalog 的那份)
 * @returns {{path, source, tsName, wsName, patched} | null}
 */
export function findMoltenRefreshChunk(paths) {
  if (!existsSync(paths.moltenRendererAssetsDir)) return null;
  let files;
  try { files = readdirSync(paths.moltenRendererAssetsDir); } catch { return null; }
  for (const f of files) {
    if (!f.startsWith('startup-shared-') || !f.endsWith('.js')) continue;
    const p = join(paths.moltenRendererAssetsDir, f);
    let source;
    try { source = readFileSync(p, 'utf-8'); } catch { continue; }
    if (!source.includes('models.catalog')) continue;
    const m = source.match(REFRESH_ANCHOR_RE);
    if (!m) continue;
    return { path: p, source, tsName: m[1], wsName: m[2], patched: source.includes(REFRESH_MARKER) };
  }
  return null;
}

function buildRefreshSnippet(tsName, wsName) {
  return `\n${REFRESH_MARKER}\nglobalThis.__byokMoltenRefreshModels=function(){try{return ${wsName}().refreshModels().then(function(r){${tsName}.ingest(r);return"molten"})}catch(e){console.warn("[BYOK] molten refreshModels threw:",e&&e.message||e);return"error"}};\n`;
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

/** molten engine 补丁状态: router 是否注入 + 是否已强制 HTTP/1.1 */
export function inspectMoltenEnginePatch(paths) {
  const entryPath = getMoltenEngineEntryPath(paths);
  const result = { present: !!entryPath, entryPath, router: false, http11: false, http11Anchor: false };
  if (!entryPath) return result;
  try {
    const entry = readFileSync(entryPath, 'utf-8');
    result.router = isNodeHttp11RouterPatched(entry, MOLTEN_ENGINE_ROUTER_MARKER, { requireFetch: true });
  } catch {}
  const enginePath = paths.moltenEngineJs;
  if (enginePath && existsSync(enginePath)) {
    try {
      const src = readFileSync(enginePath, 'utf-8');
      result.http11 = src.includes(ENGINE_HTTP11_MARKER);
      result.http11Anchor = result.http11 || ENGINE_HTTP11_RE.test(src);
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
    // 账户信息 REST (Hn -> fetch) 走 undici, 需 fetch 层重写
    interceptFetch: true,
  });

  // 1. engine 入口注入 HTTP/1.1 白名单 router (含 fetch 层 REST 重写)
  let entry = stripLegacyRouterPayload(readFileSync(entryPath, 'utf-8'));
  if (isNodeHttp11RouterPatched(entry, MOLTEN_ENGINE_ROUTER_MARKER, { requireFetch: true })) {
    log?.(`[molten] engine router already injected (${basename(entryPath)})`);
  } else {
    entry = insertAfterUseStrict(entry, router);
    createBackup(entryPath, TAG, log);
    writeFileSync(entryPath, entry);
    log?.(`  Molten engine HTTP/1.1 router injected (http.request + fetch): ${basename(entryPath)}`);
  }

  // 2. 强制 engine connect transport 走 HTTP/1.1 (hd() 里的 P$e 判定)
  const enginePath = paths.moltenEngineJs;
  if (!enginePath || !existsSync(enginePath)) {
    log?.('[molten] engine.cjs not found — http version not patched');
    return;
  }
  const engine = readFileSync(enginePath, 'utf-8');
  if (engine.includes(ENGINE_HTTP11_MARKER)) {
    log?.(`[molten] engine http1.1 already forced (${basename(enginePath)})`);
    return;
  }
  if (!ENGINE_HTTP11_RE.test(engine)) {
    log?.('[molten] WARNING: engine http version anchor not found — HTTP/1.1 routing skipped');
    return;
  }
  const patched = engine.replace(ENGINE_HTTP11_RE, m => `/* ${ENGINE_HTTP11_MARKER} */"1.1"`);
  createBackup(enginePath, TAG, log);
  writeFileSync(enginePath, patched);
  log?.(`  Molten engine http1.1 forced: ${basename(enginePath)}`);
}

/** 汇总 molten 补丁状态 (供 status / check / install 复用) */
export function inspectMoltenPatch(paths) {
  const result = {
    present: !!paths.hasMolten,
    hook: false,
    csp: false,
    refreshAnchor: false,
    refresh: false,
    enginePresent: false,
    engineRouter: false,
    engineHttp11: false,
    engineHttp11Anchor: false,
  };
  if (!result.present || !existsSync(paths.moltenRendererIndex)) {
    result.present = false;
    return result;
  }
  const html = readFileSync(paths.moltenRendererIndex, 'utf-8');
  result.csp = !patchMoltenCsp(html).missing && html.includes(CSP_LOCAL);
  const entryPath = findMoltenEntryPath(paths, html);
  if (entryPath) {
    try { result.hook = isMoltenHookCurrent(readFileSync(entryPath, 'utf-8')); } catch {}
  }
  const chunk = findMoltenRefreshChunk(paths);
  result.refreshAnchor = !!chunk;
  result.refresh = !!(chunk && chunk.patched);
  const engine = inspectMoltenEnginePatch(paths);
  result.enginePresent = engine.present;
  result.engineRouter = engine.router;
  result.engineHttp11 = engine.http11;
  result.engineHttp11Anchor = engine.http11Anchor;
  return result;
}

/** 是否已完整打上 molten 补丁 (无 molten 的旧版视为已打) */
export function isMoltenPatched(paths) {
  const r = inspectMoltenPatch(paths);
  if (!r.present) return true;
  return r.hook && r.csp && (!r.refreshAnchor || r.refresh)
    && (!r.enginePresent || (r.engineRouter && r.engineHttp11));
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

  // 2. index.html CSP connect-src 放行本地 BYOK server (EventSource / fetch)
  const csp = patchMoltenCsp(indexHtml);
  if (csp.missing) {
    log?.('[molten] WARNING: CSP connect-src not found — hook cannot reach local BYOK server');
  } else if (csp.changed) {
    createBackup(paths.moltenRendererIndex, TAG, log);
    writeFileSync(paths.moltenRendererIndex, csp.html);
    log?.(`  Molten CSP connect-src allows ${CSP_LOCAL} (BYOK server)`);
  } else {
    log?.('[molten] CSP connect-src already allows local BYOK server');
  }

  // 3. 模型目录刷新桥 (startup-shared chunk)
  const chunk = findMoltenRefreshChunk(paths);
  if (!chunk) {
    log?.('[molten] model refresh anchor not found (pre-3.32 / layout changed) — skipped');
  } else if (chunk.patched) {
    log?.(`[molten] refresh bridge already present: ${basename(chunk.path)}`);
  } else {
    createBackup(chunk.path, TAG, log);
    writeFileSync(chunk.path, chunk.source + buildRefreshSnippet(chunk.tsName, chunk.wsName));
    log?.(`  Molten model refresh bridge injected: ${basename(chunk.path)} (${chunk.wsName}().refreshModels -> ${chunk.tsName}.ingest)`);
  }

  // 4. engine 进程路由 (模型列表/Agent 请求直连 api2/api5 的 connect 客户端在 molten engine 里)
  patchMoltenEngine(paths, log);
}
