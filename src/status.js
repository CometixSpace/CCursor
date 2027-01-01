/**
 * ccursor status — check install state
 */
import { readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { findCursorPathsDetailed, formatDiagnostic } from './detect.js';
import { isExtensionInstalled } from './extension-embed.js';
import { hasBackup } from './backup.js';
import { CCURSOR_DIR } from './routes.js';
import { PROVIDERS_FILE_NAME, ROUTES_FILE_NAME } from './defaults.js';
import { needsProxy39Patch, isProxy39Patched, getProxy39Target } from './patch-proxy-39.js';
import { inspectAlwaysLocalPatch } from './patch-always-local.js';
import { getAgentHostBackupTargets, inspectAgentHostPatch } from './patch-agent-host.js';
import { isInjectCurrent, isInjectPatched } from './patch-inject.js';
import {
  hasAuthFetchBypass,
  hasAuthServiceRefresh,
  isAuthFetchGuarded,
  isAuthServiceCaptured,
} from './auth-fetch-guard.js';
import { getMoltenBackupTargets, inspectMoltenPatch } from './patch-molten.js';

const ok = s => `\x1b[32m✓ ${s}\x1b[0m`;
const fail = s => `\x1b[31m✗ ${s}\x1b[0m`;
const na = s => `\x1b[2m- ${s}\x1b[0m`;

export async function status() {
  const { paths, diagnostic } = findCursorPathsDetailed();
  if (!paths) {
    console.log(fail('Cursor installation not found'));
    console.log('');
    console.log(formatDiagnostic(diagnostic));
    return;
  }

  console.log(`Cursor: ${paths.appRoot}\n`);

  // Extension
  const extInstalled = isExtensionInstalled(paths);
  console.log(extInstalled ? ok('Extension installed') : fail('Extension not installed'));

  // Inject (desktop)
  if (existsSync(paths.workbenchJs)) {
    const wb = readFileSync(paths.workbenchJs, 'utf-8');
    const injected = isInjectPatched(wb);
    // 已注入但修订号过旧 = 旧版 ccursor 安装的 hook, 缺少新行为 (如 glass renderer 层路由), 需 update
    console.log(!injected ? fail('Renderer hook not injected (desktop)')
      : isInjectCurrent(wb) ? ok('Renderer hook injected (desktop)')
        : fail('Renderer hook outdated (desktop) — run "ccursor update"'));
    if (hasAuthFetchBypass(wb)) {
      console.log(isAuthFetchGuarded(wb)
        ? ok('Auth fetch guard active (desktop: whitelisted REST → renderer fetch)')
        : fail('Auth fetch guard missing (desktop: /auth/* bypasses renderer fetch via Shared Process)'));
    }
    if (hasAuthServiceRefresh(wb)) {
      console.log(isAuthServiceCaptured(wb)
        ? ok('Auth service ref active (desktop: SSE-open membership refresh)')
        : fail('Auth service ref missing (desktop: startup ECONNREFUSED may delay membership refresh)'));
    }
  } else {
    console.log(na('workbench.desktop.main.js not found'));
  }

  // Inject (glass / Agent Window)
  if (existsSync(paths.glassJs)) {
    const gl = readFileSync(paths.glassJs, 'utf-8');
    const injected = isInjectPatched(gl);
    // 已注入但修订号过旧 = 旧版 ccursor 安装的 hook, 缺少新行为 (如 glass renderer 层路由), 需 update
    console.log(!injected ? fail('Renderer hook not injected (glass)')
      : isInjectCurrent(gl) ? ok('Renderer hook injected (glass)')
        : fail('Renderer hook outdated (glass) — run "ccursor update"'));
    if (hasAuthFetchBypass(gl)) {
      console.log(isAuthFetchGuarded(gl)
        ? ok('Auth fetch guard active (glass: whitelisted REST → renderer fetch)')
        : fail('Auth fetch guard missing (glass: /auth/* bypasses renderer fetch via Shared Process)'));
    }
    if (hasAuthServiceRefresh(gl)) {
      console.log(isAuthServiceCaptured(gl)
        ? ok('Auth service ref active (glass: SSE-open membership refresh)')
        : fail('Auth service ref missing (glass: startup ECONNREFUSED may delay membership refresh)'));
    }
  } else {
    console.log(na('workbench.glass.main.js not found (pre-3.8)'));
  }

  // Inject (molten / Agents Window, 3.26.16+ gate molten_agents_window)
  if (paths.hasMolten) {
    const m = inspectMoltenPatch(paths);
    if (m.hook && m.csp && (!m.refreshAnchor || m.refresh)) {
      console.log(ok(`Molten renderer hook injected (Agents Window${m.refreshAnchor ? '' : ', no refresh anchor'})`));
    } else {
      const missing = [];
      if (!m.hook) missing.push('hook');
      if (!m.csp) missing.push('CSP');
      if (m.refreshAnchor && !m.refresh) missing.push('refresh');
      console.log(fail(`Molten renderer hook incomplete (Agents Window): missing ${missing.join('/')}`));
    }
    if (m.enginePresent) {
      console.log(m.engineRouter ? ok('Molten engine HTTP/1.1 router active') : fail('Molten engine HTTP/1.1 router missing'));
      console.log(m.engineSupervisor ? ok('Molten engine standalone BYOK supervisor active') : fail('Molten engine standalone BYOK supervisor missing'));
      console.log(m.engineHttp11 ? ok('Molten engine http1.1 transport forced') : fail('Molten engine http1.1 transport not forced'));
    } else {
      console.log(na('molten engine not found'));
    }
  } else {
    console.log(na('molten renderer not found (pre-3.26.16)'));
  }

  // Legacy Agent transport (cursor-always-local)
  const alwaysLocal = inspectAlwaysLocalPatch(paths);
  if (alwaysLocal.present) {
    console.log(alwaysLocal.router ? ok('Legacy Agent HTTP/1.1 router active') : fail('Legacy Agent HTTP/1.1 router missing'));
    if (alwaysLocal.websocketRequired) {
      console.log(alwaysLocal.websocketDisabled
        ? ok('Legacy Agent WebSocket bypass disabled')
        : fail('Legacy Agent WebSocket bypass is active'));
    }
    if (alwaysLocal.http1Required) {
      console.log(alwaysLocal.http1Guarded
        ? ok('Legacy Agent HTTP/1.1 dynamic guard active')
        : fail('Legacy Agent HTTP/1.1 dynamic guard missing'));
    }
  }
  else {
    console.log(na('cursor-always-local not found'));
  }

  // Independent Agent Host transport (Cursor 3.13+)
  const agentHost = inspectAgentHostPatch(paths);
  if (!agentHost.present) {
    console.log(na('cursor-agent-host not found (pre-3.13)'));
  }
  else {
    console.log(agentHost.router ? ok('Agent Host HTTP/1.1 router active') : fail('Agent Host HTTP/1.1 router missing'));
    if (agentHost.turnRouteRequired) {
      console.log(agentHost.turnRoute
        ? ok('Agent Host turn route guarded (BYOK → connect, OFF unchanged)')
        : fail('Agent Host turn route unguarded (BYOK turns may reach managed-local)'));
    }
    else {
      console.log(na('Agent Host turn router not present (pre-3.16.29)'));
    }
    console.log(agentHost.networkTargets.length > 0
      ? ok(`Agent Host network target verified (${agentHost.networkTargets.map(file => file.split(/[\\/]/).pop()).join(', ')})`)
      : fail('Agent Host network target not found'));
    if (agentHost.websocketTargets.length > 0) {
      console.log(agentHost.websocketDisabled
        ? ok('Agent Host WebSocket bypass disabled')
        : fail('Agent Host WebSocket bypass is active'));
    }
    else {
      console.log(na('Agent Host WebSocket transport not present (3.13–3.15)'));
    }
    console.log(agentHost.http1Guarded
      ? ok('Agent Host HTTP/1.1 dynamic guard active')
      : fail('Agent Host HTTP/1.1 dynamic guard missing'));
    if (agentHost.daemonPresent) {
      if (agentHost.daemonPatched) {
        console.log(ok('Agent Host daemon (daemon.cjs) router/WS/HTTP1.1/turn-route active'));
      }
      else {
        const missing = [];
        if (!agentHost.daemonRouter) missing.push('router');
        if (!agentHost.daemonWebsocketDisabled) missing.push('WS');
        if (!agentHost.daemonHttp1Guarded) missing.push('HTTP1.1');
        if (!agentHost.daemonTurnRoute) missing.push('turn-route');
        const detail = missing.length > 0 ? missing.join('/') : 'fingerprint';
        console.log(fail(`Agent Host daemon (daemon.cjs) patch incomplete (missing: ${detail})`));
      }
    }
    else {
      console.log(na('Agent Host daemon (daemon.cjs) not present (pre-3.26)'));
    }
  }

  // Sig bypass
  if (existsSync(paths.extensionHostJs)) {
    const eh = readFileSync(paths.extensionHostJs, 'utf-8');
    const bypassed = eh.includes('if(!1)') && !/if\(!\w\.valid\)/.test(eh);
    console.log(bypassed ? ok('Signature bypass active') : fail('Signature bypass not active'));
  } else {
    console.log(na('extensionHostProcess.js not found'));
  }

  // Cursor 3.9+ always-local singleton BYOK router/proxy sync
  if (needsProxy39Patch(paths)) {
    console.log(isProxy39Patched(paths) ? ok('Cursor 3.9 singleton BYOK router/proxy patch active') : fail('Cursor 3.9 singleton BYOK router/proxy patch missing'));
  } else if (existsSync(getProxy39Target(paths))) {
    console.log(na('Cursor 3.9 singleton BYOK router/proxy patch not required'));
  }

  // ~/.ccursor 资源
  console.log('');
  const routesPath = join(CCURSOR_DIR, ROUTES_FILE_NAME);
  const providersPath = join(CCURSOR_DIR, PROVIDERS_FILE_NAME);
  console.log(existsSync(routesPath) ? ok(`routes.json: ${routesPath}`) : fail(`routes.json missing at ${routesPath}`));
  console.log(existsSync(providersPath) ? ok(`providers.json: ${providersPath}`) : fail(`providers.json missing at ${providersPath}`));

  // Backups
  console.log('');
  const backupFiles = [...new Set([
    paths.workbenchJs,
    paths.glassJs,
    paths.alwaysLocalMain,
    paths.alwaysLocalSingletonJs,
    paths.extensionHostJs,
    paths.productJson,
    ...getAgentHostBackupTargets(paths),
    ...getMoltenBackupTargets(paths),
  ])];
  const backupCount = backupFiles.filter(f => hasBackup(f)).length;
  console.log(`Backups: ${backupCount}/${backupFiles.length} files backed up`);
}
