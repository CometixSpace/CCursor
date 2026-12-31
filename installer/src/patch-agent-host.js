/**
 * Cursor Agent Host patch (3.13+).
 *
 * Agent Host runs in a dedicated Extension Host role, so the legacy
 * cursor-always-local process router cannot affect its independent transport.
 * This patch installs the shared HTTP/1.1 router in dist/main.js and disables
 * the Agent WebSocket selector. Cursor's existing `cursor.general.disableHttp2`
 * policy remains untouched.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import { basename, dirname, join } from 'path';
import * as acorn from 'acorn';
import { createBackup } from './backup.js';
import { updateChecksums } from './checksum.js';
import { buildNodeHttp11RouterPayload, isNodeHttp11RouterPatched, stripLegacyRouterPayload } from './node-http11-router.js';
import { guardAgentHttp1, hasAgentHttp1Target, isAgentHttp1Guarded } from './agent-http1-guard.js';
import { assertTurnRouteShape, guardTurnRoute, isTurnRouteGuarded, mayContainTurnRoute } from './agent-turn-route-guard.js';
import {
  AGENT_WS_GATE_MARKER,
  AGENT_WS_ORIGINS_MARKER,
  disableAgentWebSocket,
  hasAgentWebSocketStack,
  isAgentWebSocketDisabled,
} from './agent-websocket-guard.js';

export { disableAgentWebSocket, hasAgentWebSocketStack, isAgentWebSocketDisabled };
const TAG = 'agent-host';
export const AGENT_HOST_ROUTER_MARKER = '__byokAgentHostUrlRewrite';
export const AGENT_HOST_DAEMON_ROUTER_MARKER = '__byokAgentHostDaemonUrlRewrite';
// Backward-compatible export names; new injections use topology-neutral markers.
export const AGENT_HOST_WS_GATE_MARKER = AGENT_WS_GATE_MARKER;
export const AGENT_HOST_WS_ORIGINS_MARKER = AGENT_WS_ORIGINS_MARKER;

const ENTRY_FINGERPRINTS = [
  'cursorAgentHostEnabled',
  'registerAgentHostProvider',
  'Activating agent host extension',
];
const NETWORK_FINGERPRINTS = [
  'agent.v1.AgentService',
  'RunSSE',
  'BidiAppend',
  'AiConnectTransportHandler',
  'HTTP/1.1 transport created with network settings',
];
const DAEMON_NETWORK_FINGERPRINTS = [
  'agent.v1.AgentService',
  'RunSSE',
  'BidiAppend',
  'HTTP/1.1 transport created with network settings',
];

function parseBundle(source, label) {
  try {
    return acorn.parse(source, { ecmaVersion: 'latest', sourceType: 'script', allowHashBang: true });
  }
  catch (error) {
    throw new Error(`${label} JavaScript parse failed: ${error.message}`);
  }
}

function prependAfterShebang(source, prefix) {
  if (source.startsWith('#!')) {
    const nl = source.indexOf('\n');
    if (nl !== -1) return source.slice(0, nl + 1) + prefix + source.slice(nl + 1);
  }
  return prefix + source;
}

function agentHostDist(paths) {
  return paths.agentHostDist || dirname(paths.agentHostMain);
}

function agentHostDaemonBin(paths) {
  return paths.agentHostDaemonBin || join(agentHostDist(paths), 'agent-host-daemon', 'dist', 'bin', 'daemon.cjs');
}

export function hasAgentHostDaemon(paths) {
  if (!hasAgentHost(paths)) return false;
  const bin = agentHostDaemonBin(paths);
  return Boolean(bin && existsSync(bin));
}

export function hasAgentHost(paths) {
  return Boolean(paths.agentHostMain && existsSync(paths.agentHostMain));
}

function hasValidPackage(paths) {
  const packagePath = paths.agentHostPackageJson || join(dirname(agentHostDist(paths)), 'package.json');
  if (!existsSync(packagePath)) return false;
  try {
    const pkg = JSON.parse(readFileSync(packagePath, 'utf-8'));
    return pkg.name === 'cursor-agent-host' && pkg.publisher === 'anysphere' && pkg.main === './dist/main.js';
  }
  catch {
    return false;
  }
}

export function isAgentHostEntry(source) {
  return ENTRY_FINGERPRINTS.every(fingerprint => source.includes(fingerprint));
}

export function isAgentHostNetworkSource(source) {
  return NETWORK_FINGERPRINTS.every(fingerprint => source.includes(fingerprint));
}

export function isAgentHostDaemonNetworkSource(source) {
  return DAEMON_NETWORK_FINGERPRINTS.every(fingerprint => source.includes(fingerprint));
}

function listDistJavaScript(paths) {
  const dist = agentHostDist(paths);
  if (!existsSync(dist)) return [];
  return readdirSync(dist, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.js') && !entry.name.endsWith('.unminify.js'))
    .map(entry => join(dist, entry.name));
}

export function findAgentHostNetworkTargets(paths) {
  const targets = [];
  for (const file of listDistJavaScript(paths)) {
    const source = readFileSync(file, 'utf-8');
    if (isAgentHostNetworkSource(source)) targets.push(file);
  }
  return targets;
}

function buildAgentHostRouter() {
  return buildNodeHttp11RouterPayload({
    guardMarker: AGENT_HOST_ROUTER_MARKER,
    processLabel: 'agent-host',
  });
}

function buildAgentHostDaemonRouter() {
  return buildNodeHttp11RouterPayload({
    guardMarker: AGENT_HOST_DAEMON_ROUTER_MARKER,
    processLabel: 'agent-host-daemon',
    // daemon 为所有窗口共用, 不带窗口号 (见 buildNodeHttp11RouterPayload)
    sharedProcess: true,
  });
}

function prepareAgentHostPatch(paths, log) {
  if (!hasValidPackage(paths)) throw new Error('cursor-agent-host package fingerprint mismatch');

  const originalEntry = readFileSync(paths.agentHostMain, 'utf-8');
  if (!isAgentHostEntry(originalEntry)) throw new Error('cursor-agent-host entry fingerprint mismatch');

  const networkTargets = findAgentHostNetworkTargets(paths);
  if (networkTargets.length === 0) throw new Error('Agent Host network transport chunk not found by content fingerprint');

  const originalByFile = new Map();
  for (const file of new Set([paths.agentHostMain, ...networkTargets])) {
    originalByFile.set(file, readFileSync(file, 'utf-8'));
  }
  const patchedByFile = new Map(originalByFile);

  // 先剥离旧版本路由块, 避免新旧 payload 叠加 (见 node-http11-router.js stripLegacyRouterPayload)
  let entry = stripLegacyRouterPayload(patchedByFile.get(paths.agentHostMain));
  if (!isNodeHttp11RouterPatched(entry, AGENT_HOST_ROUTER_MARKER)) {
    entry = buildAgentHostRouter() + entry;
    log?.('  Agent Host HTTP/1.1 whitelist router injected');
  }

  patchedByFile.set(paths.agentHostMain, entry);

  let websocketTargets = 0;
  let http1Targets = 0;
  for (const file of networkTargets) {
    let source = patchedByFile.get(file);
    if (hasAgentWebSocketStack(source)) {
      websocketTargets++;
      const disabled = disableAgentWebSocket(source, basename(file));
      source = disabled.source;
      log?.(`  Agent WebSocket disabled in content-matched chunk: ${basename(file)}`);
    }
    if (hasAgentHttp1Target(source)) {
      http1Targets++;
      const http1 = guardAgentHttp1(source, basename(file));
      source = http1.source;
      if (http1.changed) log?.(`  Agent Host HTTP/1.1 dynamic guard injected: ${basename(file)}`);
    }
    patchedByFile.set(file, source);
  }

  // Turn 路由守卫 (3.16.29+): BYOK 接管 RunSSE 时把 managed-local eligible 改走 connect。
  // 3.16.29–3.18.25 在懒加载 chunk, 3.19.19+ 在 main.js —— 按内容扫描全部 dist 文件。
  const distFiles = listDistJavaScript(paths).map(file => ({ file, source: patchedByFile.get(file) ?? readFileSync(file, 'utf-8') }));
  const { required: turnRouteRequired } = assertTurnRouteShape(distFiles);
  let turnRouteTargets = 0;
  for (const { file, source } of distFiles) {
    if (!mayContainTurnRoute(source)) continue;
    if (!originalByFile.has(file)) originalByFile.set(file, readFileSync(file, 'utf-8'));
    const guarded = guardTurnRoute(source, basename(file));
    if (guarded.changed || guarded.guarded) turnRouteTargets++;
    if (guarded.changed) {
      patchedByFile.set(file, guarded.source);
      log?.(`  Agent Host turn route guarded (BYOK → connect): ${basename(file)}`);
    }
  }

  // 独立守护进程 (Cursor 3.26+): agent-host-daemon/dist/bin/daemon.cjs
  const daemonPresent = hasAgentHostDaemon(paths);
  let daemonWebsocket = false;
  let daemonTurnRoute = false;
  if (daemonPresent) {
    const daemonBin = agentHostDaemonBin(paths);
    const originalDaemon = readFileSync(daemonBin, 'utf-8');
    if (!isAgentHostDaemonNetworkSource(originalDaemon)) {
      throw new Error('Agent Host daemon (daemon.cjs) network fingerprint mismatch');
    }
    originalByFile.set(daemonBin, originalDaemon);

    let daemon = stripLegacyRouterPayload(originalDaemon);
    if (!isNodeHttp11RouterPatched(daemon, AGENT_HOST_DAEMON_ROUTER_MARKER)) {
      daemon = prependAfterShebang(daemon, buildAgentHostDaemonRouter());
      log?.('  Agent Host daemon (daemon.cjs) HTTP/1.1 whitelist router injected');
    }

    if (hasAgentWebSocketStack(daemon)) {
      daemonWebsocket = true;
      const disabled = disableAgentWebSocket(daemon, basename(daemonBin));
      daemon = disabled.source;
      if (disabled.changed) log?.('  Agent WebSocket disabled in Agent Host daemon: daemon.cjs');
    }

    if (hasAgentHttp1Target(daemon)) {
      const http1 = guardAgentHttp1(daemon, basename(daemonBin));
      daemon = http1.source;
      if (http1.changed) log?.('  Agent Host daemon HTTP/1.1 dynamic guard injected: daemon.cjs');
    }

    assertTurnRouteShape([{ file: daemonBin, source: daemon }]);
    if (mayContainTurnRoute(daemon)) {
      const guarded = guardTurnRoute(daemon, basename(daemonBin));
      if (guarded.changed || guarded.guarded) daemonTurnRoute = true;
      if (guarded.changed) {
        daemon = guarded.source;
        log?.('  Agent Host daemon turn route guarded (BYOK → connect): daemon.cjs');
      }
    }

    patchedByFile.set(daemonBin, daemon);
  }

  for (const [file, source] of patchedByFile) {
    if (source !== originalByFile.get(file)) parseBundle(source, basename(file));
  }

  return {
    originalByFile,
    patchedByFile,
    networkTargets,
    websocketTargets,
    http1Targets,
    turnRouteRequired,
    turnRouteTargets,
    daemonPresent,
    daemonWebsocket,
    daemonTurnRoute,
  };
}

export function patchAgentHost(paths, log) {
  if (!hasAgentHost(paths)) {
    log?.('[agent-host] Not present (Cursor < 3.13), skipping');
    return false;
  }

  log?.('[agent-host] Patching independent Agent Host transport...');
  const prepared = prepareAgentHostPatch(paths, log);
  const modified = [];

  for (const [file, source] of prepared.patchedByFile) {
    if (source === prepared.originalByFile.get(file)) continue;
    createBackup(file, TAG, log);
    writeFileSync(file, source);
    modified.push(file);
  }

  if (modified.length === 0) {
    log?.('[agent-host] Already fully patched');
    return false;
  }

  updateChecksums(paths, modified, TAG, log);
  const daemonNote = prepared.daemonPresent ? ', + daemon.cjs' : '';
  log?.(`[agent-host] Done (${modified.length} file(s), ${prepared.networkTargets.length} network chunk(s), ${prepared.websocketTargets} WebSocket chunk(s)${daemonNote})`);
  return true;
}

export function inspectAgentHostPatch(paths) {
  if (!hasAgentHost(paths)) {
    return {
      present: false,
      required: false,
      fullyPatched: true,
      entryValid: true,
      router: true,
      turnRoute: true,
      turnRouteRequired: false,
      networkTargets: [],
      websocketTargets: [],
      websocketDisabled: true,
      http1Guarded: true,
      daemonPresent: false,
      daemonRouter: true,
      daemonWebsocketDisabled: true,
      daemonHttp1Guarded: true,
      daemonTurnRoute: true,
      daemonTurnRouteRequired: false,
      daemonPatched: true,
      errors: [],
    };
  }

  const errors = [];
  const packageValid = hasValidPackage(paths);
  if (!packageValid) errors.push('package fingerprint mismatch');
  let entry = '';
  try { entry = readFileSync(paths.agentHostMain, 'utf-8'); }
  catch (error) { errors.push(error.message); }

  const entryValid = Boolean(entry) && isAgentHostEntry(entry);
  if (!entryValid) errors.push('entry fingerprint mismatch');
  const router = Boolean(entry) && isNodeHttp11RouterPatched(entry, AGENT_HOST_ROUTER_MARKER);

  // Turn 路由守卫: 存在 eligible 分支的文件必须全部已守卫
  let turnRouteRequired = false;
  let turnRoute = true;
  try {
    const distFiles = listDistJavaScript(paths).map(file => ({ file, source: readFileSync(file, 'utf-8') }));
    turnRouteRequired = assertTurnRouteShape(distFiles).required;
    for (const { file, source } of distFiles) {
      if (mayContainTurnRoute(source) && !isTurnRouteGuarded(source, basename(file))) turnRoute = false;
    }
  }
  catch (error) {
    turnRoute = false;
    errors.push(error.message);
  }
  if (turnRouteRequired && !turnRoute) errors.push('turn route not guarded (managed-local eligible reachable under BYOK)');

  let networkTargets = [];
  try { networkTargets = findAgentHostNetworkTargets(paths); }
  catch (error) { errors.push(error.message); }
  if (networkTargets.length === 0) errors.push('network transport chunk not found');

  const websocketTargets = [];
  let websocketDisabled = true;
  let http1Guarded = true;
  for (const file of networkTargets) {
    try {
      const source = readFileSync(file, 'utf-8');
      if (hasAgentWebSocketStack(source)) {
        websocketTargets.push(file);
        if (!isAgentWebSocketDisabled(source, basename(file))) websocketDisabled = false;
      }
      if (hasAgentHttp1Target(source) && !isAgentHttp1Guarded(source, basename(file))) {
        http1Guarded = false;
      }
    }
    catch (error) {
      websocketDisabled = false;
      http1Guarded = false;
      errors.push(error.message);
    }
  }

  const daemonPresent = hasAgentHostDaemon(paths);
  let daemonRouter = true;
  let daemonWebsocketDisabled = true;
  let daemonHttp1Guarded = true;
  let daemonTurnRouteRequired = false;
  let daemonTurnRoute = true;
  let daemonPatched = true;
  if (daemonPresent) {
    const daemonBin = agentHostDaemonBin(paths);
    let daemonSource = '';
    try { daemonSource = readFileSync(daemonBin, 'utf-8'); }
    catch (error) { errors.push(error.message); }

    const daemonValid = Boolean(daemonSource) && isAgentHostDaemonNetworkSource(daemonSource);
    if (!daemonValid) errors.push('daemon network fingerprint mismatch');
    daemonRouter = Boolean(daemonSource) && isNodeHttp11RouterPatched(daemonSource, AGENT_HOST_DAEMON_ROUTER_MARKER);

    if (daemonSource) {
      try {
        if (hasAgentWebSocketStack(daemonSource)) {
          daemonWebsocketDisabled = isAgentWebSocketDisabled(daemonSource, basename(daemonBin));
        }
      }
      catch (error) {
        daemonWebsocketDisabled = false;
        errors.push(error.message);
      }

      try {
        if (hasAgentHttp1Target(daemonSource)) {
          daemonHttp1Guarded = isAgentHttp1Guarded(daemonSource, basename(daemonBin));
        }
      }
      catch (error) {
        daemonHttp1Guarded = false;
        errors.push(error.message);
      }

      try {
        daemonTurnRouteRequired = assertTurnRouteShape([{ file: daemonBin, source: daemonSource }]).required;
        if (mayContainTurnRoute(daemonSource) && !isTurnRouteGuarded(daemonSource, basename(daemonBin))) {
          daemonTurnRoute = false;
        }
      }
      catch (error) {
        daemonTurnRoute = false;
        errors.push(error.message);
      }
    }
    else {
      daemonWebsocketDisabled = false;
      daemonHttp1Guarded = false;
      daemonTurnRoute = false;
    }

    if (daemonTurnRouteRequired && !daemonTurnRoute) {
      errors.push('daemon turn route not guarded (managed-local eligible reachable under BYOK)');
    }
    daemonPatched = daemonValid && daemonRouter && daemonWebsocketDisabled && daemonHttp1Guarded && daemonTurnRoute;
  }

  const fullyPatched = packageValid && entryValid && router && turnRoute
    && networkTargets.length > 0 && websocketDisabled && http1Guarded && daemonPatched && errors.length === 0;
  return {
    present: true,
    required: true,
    fullyPatched,
    entryValid,
    router,
    turnRoute,
    turnRouteRequired,
    networkTargets,
    websocketTargets,
    websocketDisabled,
    http1Guarded,
    daemonPresent,
    daemonRouter,
    daemonWebsocketDisabled,
    daemonHttp1Guarded,
    daemonTurnRoute,
    daemonTurnRouteRequired,
    daemonPatched,
    errors,
  };
}

export function isAgentHostPatched(paths) {
  return inspectAgentHostPatch(paths).fullyPatched;
}

export function checkAgentHostPatch(paths, log) {
  if (!hasAgentHost(paths)) {
    log?.('  cursor-agent-host not present (pre-3.13, not required)');
    return true;
  }

  const current = inspectAgentHostPatch(paths);
  if (current.fullyPatched) {
    const daemonSummary = current.daemonPresent ? ' + daemon.cjs' : '';
    log?.(`  Already patched: entry + ${current.networkTargets.length} content-matched network chunk(s)${daemonSummary}`);
    return true;
  }

  try {
    const prepared = prepareAgentHostPatch(paths, log);
    log?.(`  [OK] Agent Host entry/router target found`);
    log?.(`  [OK] ${prepared.networkTargets.length} network chunk(s) found by semantic fingerprints`);
    log?.(`  [OK] ${prepared.websocketTargets} WebSocket chunk(s) can be disabled`);
    log?.(`  [OK] ${prepared.http1Targets} HTTP/1.1 dynamic guard target(s) verified`);
    log?.(prepared.turnRouteRequired
      ? `  [OK] turn route guard target found in ${prepared.turnRouteTargets} file(s)`
      : '  [OK] turn router not present (pre-3.16.29, not required)');
    if (prepared.daemonPresent) {
      log?.('  [OK] Agent Host daemon (daemon.cjs) router/WS/HTTP1.1/turn-route targets verified');
    }
    return true;
  }
  catch (error) {
    log?.(`  [FAIL] ${error.message}`);
    return false;
  }
}

/** Discover original paths from tagged backups without relying on chunk IDs. */
export function getAgentHostBackupTargets(paths) {
  const targets = new Set();
  if (paths.agentHostMain) targets.add(paths.agentHostMain);
  const daemonBin = (paths.agentHostDaemonBin || paths.agentHostDist || paths.agentHostMain)
    ? agentHostDaemonBin(paths)
    : null;
  if (daemonBin && existsSync(daemonBin)) targets.add(daemonBin);

  const marker = `.backup-byok-${TAG}-`;
  const dirs = new Set();
  if (paths.agentHostDist || paths.agentHostMain) dirs.add(agentHostDist(paths));
  if (daemonBin) dirs.add(dirname(daemonBin));

  for (const dir of dirs) {
    if (!dir || !existsSync(dir)) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const index = entry.name.indexOf(marker);
      if (index > 0) targets.add(join(dir, entry.name.slice(0, index)));
    }
  }
  return [...targets].sort();
}
