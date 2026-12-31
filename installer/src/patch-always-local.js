/**
 * Legacy Always-Local Patch — shared HTTP/1.1 router + WebSocket guard + signature bypass.
 */
import { readFileSync, writeFileSync, existsSync } from 'fs';
import { createBackup } from './backup.js';
import { updateChecksums } from './checksum.js';
import { buildNodeHttp11RouterPayload, isNodeHttp11RouterPatched, stripLegacyRouterPayload } from './node-http11-router.js';
import { guardAgentHttp1, hasAgentHttp1Target, isAgentHttp1Guarded } from './agent-http1-guard.js';
import { disableAgentWebSocket, hasAgentWebSocketStack, isAgentWebSocketDisabled } from './agent-websocket-guard.js';

export const ALWAYS_LOCAL_ROUTER_MARKER = '__byokUrlRewrite';
const SIG_PATTERN = /if\(!\w\.valid\)/;

/** Shared router payload for the legacy Agent process. */
function buildPayload() {
  return buildNodeHttp11RouterPayload({
    guardMarker: ALWAYS_LOCAL_ROUTER_MARKER,
    processLabel: 'always-local',
  });
}

export function patchAlwaysLocal(paths, log) {
  log?.('[always-local] Patching...');

  if (!existsSync(paths.alwaysLocalMain)) throw new Error(`Not found: ${paths.alwaysLocalMain}`);
  if (!existsSync(paths.extensionHostJs)) throw new Error(`Not found: ${paths.extensionHostJs}`);

  const modified = [];
  const original = readFileSync(paths.alwaysLocalMain, 'utf-8');
  // 先剥离旧版本路由块 (直接 install 时可能残留), 否则新版会叠加在旧版之上 ——
  // 各版本守卫标记互不相同, 叠加后两层都会包装 http.request
  let patched = stripLegacyRouterPayload(original);

  // 1. Shared process-local router.
  if (!isNodeHttp11RouterPatched(patched, ALWAYS_LOCAL_ROUTER_MARKER)) {
    patched = buildPayload() + patched;
    log?.('  HTTP/1.1 whitelist router injected');
  }
  else {
    log?.('  HTTP/1.1 whitelist router already active');
  }

  // 2. Cursor 3.16+ embeds the same Agent WebSocket selector in the legacy
  //    bundle. It must be disabled too or false/auto topology can bypass HTTP.
  const websocket = disableAgentWebSocket(patched, 'cursor-always-local main.js');
  patched = websocket.source;
  if (websocket.required) {
    log?.('  Legacy Agent WebSocket bypass disabled');
  }

  // 2b. HTTP/1.1 dynamic transport guard (eliminates 10-minute ServerConfig race on cold start / OFF→ON toggle)
  const http1 = guardAgentHttp1(patched, 'cursor-always-local main.js');
  patched = http1.source;
  if (http1.changed) {
    log?.('  Legacy Agent HTTP/1.1 dynamic guard injected');
  }

  if (patched !== original) {
    createBackup(paths.alwaysLocalMain, 'always-local', log);
    writeFileSync(paths.alwaysLocalMain, patched);
    modified.push(paths.alwaysLocalMain);
  }

  // 3. Built-in extension signature bypass.
  const ehCode = readFileSync(paths.extensionHostJs, 'utf-8');
  const ehPatched = ehCode.includes('if(!1)') && !SIG_PATTERN.test(ehCode);
  if (ehPatched) {
    log?.('  extensionHostProcess sig bypass already applied');
  }
  else {
    const match = ehCode.match(SIG_PATTERN);
    if (!match) throw new Error('Signature validation pattern not found');
    createBackup(paths.extensionHostJs, 'always-local', log);
    writeFileSync(paths.extensionHostJs, ehCode.replace(SIG_PATTERN, 'if(!1)'));
    modified.push(paths.extensionHostJs);
    log?.(`  Sig bypass: ${match[0]} → if(!1)`);
  }

  if (modified.length > 0) updateChecksums(paths, modified, 'always-local', log);
  log?.('[always-local] Done');
}

export function inspectAlwaysLocalPatch(paths) {
  if (!existsSync(paths.alwaysLocalMain)) {
    return { present: false, router: false, fullyPatched: false };
  }
  const source = readFileSync(paths.alwaysLocalMain, 'utf-8');
  const router = isNodeHttp11RouterPatched(source, ALWAYS_LOCAL_ROUTER_MARKER);
  const websocketRequired = hasAgentWebSocketStack(source);
  const websocketDisabled = isAgentWebSocketDisabled(source, 'cursor-always-local main.js');
  const http1Required = hasAgentHttp1Target(source);
  const http1Guarded = isAgentHttp1Guarded(source, 'cursor-always-local main.js');
  return {
    present: true,
    router,
    websocketRequired,
    websocketDisabled,
    http1Required,
    http1Guarded,
    fullyPatched: router && websocketDisabled && http1Guarded,
  };
}

export function checkAlwaysLocalPatch(paths, log) {
  log?.('[check] Verifying cursor-always-local HTTP/1.1 route target...');
  if (!existsSync(paths.alwaysLocalMain)) {
    log?.('  cursor-always-local main.js not found');
    return false;
  }

  try {
    let candidate = stripLegacyRouterPayload(readFileSync(paths.alwaysLocalMain, 'utf-8'));
    if (!isNodeHttp11RouterPatched(candidate, ALWAYS_LOCAL_ROUTER_MARKER)) candidate = buildPayload() + candidate;
    candidate = disableAgentWebSocket(candidate, 'cursor-always-local main.js').source;
    candidate = guardAgentHttp1(candidate, 'cursor-always-local main.js').source;

    if (!isNodeHttp11RouterPatched(candidate, ALWAYS_LOCAL_ROUTER_MARKER)) throw new Error('router call-site verification failed');
    if (!isAgentWebSocketDisabled(candidate, 'cursor-always-local main.js')) throw new Error('legacy WebSocket disable verification failed');
    if (!isAgentHttp1Guarded(candidate, 'cursor-always-local main.js')) throw new Error('legacy HTTP/1.1 guard verification failed');
    log?.('  [OK] HTTP/1.1 router + legacy WebSocket & HTTP/1.1 dynamic guard');
    return true;
  }
  catch (error) {
    log?.(`  [FAIL] ${error.message}`);
    return false;
  }
}
