/**
 * ccursor check — dry-run verify all AST patch targets are matchable
 *
 * 有任何一项匹配不上 (或找不到 Cursor) 时退出码为 1, 脚本与跨版本批量核对可直接据此判断。
 */
import { existsSync, readFileSync } from 'fs';
import { findCursorPathsDetailed, formatDiagnostic } from './detect.js';
import { checkAlwaysLocalPatch } from './patch-always-local.js';
import { checkAgentHostPatch } from './patch-agent-host.js';
import { checkProxy39Patch, needsProxy39Patch } from './patch-proxy-39.js';
import { isInjectCurrent, isInjectPatched } from './patch-inject.js';
import { findMoltenEntryPath, inspectMoltenPatch } from './patch-molten.js';
import { hasAgentHostTopology, isAgentHostTopologyGuarded, locateTopologyRhs } from './agent-host-topology.js';
import {
  hasAuthFetchBypass,
  hasAuthServiceRefresh,
  isAuthFetchGuarded,
  isAuthServiceCaptured,
  locateAuthFetchMethod,
  locateAuthServiceCapture,
} from './auth-fetch-guard.js';
import { hasMessageEditFileDrop, isMessageEditFileDropPatched, patchMessageEditFileDrop } from './message-edit-file-drop.js';

const ok = s => `\x1b[32m✓ ${s}\x1b[0m`;
const fail = s => `\x1b[31m✗ ${s}\x1b[0m`;
const info = s => `\x1b[34m[>]\x1b[0m ${s}`;

export async function check() {
  const { paths, diagnostic } = findCursorPathsDetailed();
  if (!paths) {
    console.log(fail('Cursor installation not found'));
    console.log();
    console.log(formatDiagnostic(diagnostic));
    process.exitCode = 1;
    return;
  }

  console.log(info(`Cursor: ${paths.appRoot}`));
  console.log();

  let allOk = true;

  // 1. Renderer hook anchor (inject patch) — desktop + glass
  for (const [file, label] of [[paths.workbenchJs, 'desktop'], [paths.glassJs, 'glass']]) {
    if (!existsSync(file)) {
      if (label === 'glass') console.log(info('Glass workbench not found (pre-3.8, OK)'));
      continue;
    }
    const wb = readFileSync(file, 'utf-8');
    // 远端窗口 agent host 拓扑守卫 (3.13+): 干跑定位赋值点, 与 hook 注入同批写入
    if (!hasAgentHostTopology(wb)) {
      console.log(info(`Agent host topology (${label}): not present (pre-3.13, OK)`));
    }
    else if (isAgentHostTopologyGuarded(wb)) {
      console.log(ok(`Agent host topology (${label}): guarded`));
    }
    else {
      try {
        console.log(ok(`Agent host topology (${label}): matchable (RHS "${locateTopologyRhs(wb, label).rhs}")`));
      }
      catch (error) {
        console.log(fail(`Agent host topology (${label}): ${error.message}`));
        allOk = false;
      }
    }
    // Auth REST 通道守卫 (3.36.19+): fetchAuthEndpoint 改走 requestService IPC, 干跑定位方法定义
    if (!hasAuthFetchBypass(wb)) {
      console.log(info(`Auth fetch guard (${label}): not present (pre-3.36.19, OK)`));
    }
    else if (isAuthFetchGuarded(wb)) {
      console.log(ok(`Auth fetch guard (${label}): guarded`));
    }
    else {
      try {
        const target = locateAuthFetchMethod(wb, label);
        console.log(ok(`Auth fetch guard (${label}): matchable (fetchAuthEndpoint(${target.urlParam}, ${target.initParam}))`));
      }
      catch (error) {
        console.log(fail(`Auth fetch guard (${label}): ${error.message}`));
        allOk = false;
      }
    }
    // CursorAuthenticationService 引用捕获 (SSE open 立即触发 refreshMembership)
    if (!hasAuthServiceRefresh(wb)) {
      console.log(info(`Auth service ref (${label}): not present`));
    }
    else if (isAuthServiceCaptured(wb)) {
      console.log(ok(`Auth service ref (${label}): captured`));
    }
    else {
      try {
        locateAuthServiceCapture(wb, label);
        console.log(ok(`Auth service ref (${label}): matchable (this.refreshMembership=)`));
      }
      catch (error) {
        console.log(fail(`Auth service ref (${label}): ${error.message}`));
        allOk = false;
      }
    }
    // 历史消息编辑框文件拖放补丁: 干跑定位 prompt-edit-input 与原生 onDrop 处理器
    if (!hasMessageEditFileDrop(wb)) {
      console.log(info(`Message edit file drop (${label}): not present (older editor, OK)`));
    }
    else if (isMessageEditFileDropPatched(wb)) {
      console.log(ok(`Message edit file drop (${label}): patched`));
    }
    else {
      try {
        patchMessageEditFileDrop(wb, label);
        console.log(ok(`Message edit file drop (${label}): matchable`));
      }
      catch (error) {
        console.log(fail(`Message edit file drop (${label}): ${error.message}`));
        allOk = false;
      }
    }
    // 与 patch-inject.js 的 ANCHORS 保持一致 —— 3.17.8 起模块注册键从
    // "out-build/external/bufbuild/connect/callback-client.js" 缩短为
    // "callback-client.js",只取文件名可同时命中新旧两种形态。
    if (isInjectCurrent(wb)) {
      console.log(ok(`Renderer hook (${label}): payload + active transport call site`));
      continue;
    }
    if (isInjectPatched(wb)) {
      console.log(fail(`Renderer hook (${label}) is outdated (installed by an older ccursor) — run "ccursor update"`));
      allOk = false;
      continue;
    }
    if (wb.includes('__byokWrapTransport') || wb.includes('CURSOR-BYOK-HOOK-START')) {
      console.log(fail(`Renderer hook (${label}) is partial (payload/call-site mismatch)`));
      allOk = false;
      continue;
    }
    const anchors = [
      'callback-client.js',
      'promise-client.js',
    ];
    const found = anchors.find(a => wb.includes(a));
    if (found) {
      console.log(ok(`Inject anchor (${label}): "${found}"`));
    } else {
      console.log(fail(`Inject anchor (${label}) not found`));
      allOk = false;
    }
  }

  // 1b. Molten renderer (Agents Window, 3.26.16+ gate molten_agents_window)
  if (paths.hasMolten) {
    const entry = findMoltenEntryPath(paths);
    const html = readFileSync(paths.moltenRendererIndex, 'utf-8');
    if (!entry) {
      console.log(fail('Molten renderer module entry not found (index.html <script type="module">)'));
      allOk = false;
    } else {
      const m = inspectMoltenPatch(paths, { verifyAnchors: true });
      const entryName = entry.split(/[\\/]/).pop();
      console.log(ok(`Renderer hook (molten): ${m.hook ? 'injected' : 'matchable'} (${entryName})`));
      if (m.csp) console.log(ok('Molten CSP connect-src & frame-src: local BYOK server allowed'));
      else if (/connect-src[^;"]*/.test(html)) console.log(ok('Molten CSP connect-src & frame-src: directive matchable'));
      else {
        console.log(fail('Molten CSP connect-src directive not found'));
        allOk = false;
      }
      if (!m.refreshCatalogPresent) console.log(info('Molten model refresh catalog not present (pre-3.31, OK)'));
      else if (m.refresh) console.log(ok('Molten model refresh bridge: injected'));
      else if (m.refreshAnchor) console.log(ok(`Molten model refresh bridge: matchable (${m.refreshDetail})`));
      else {
        console.log(fail(`Molten model refresh bridge: ${m.refreshError || 'AST target not found'}`));
        allOk = false;
      }
      if (m.enginePresent) {
        console.log(ok(`Molten engine HTTP/1.1 router: ${m.engineRouter ? 'injected' : 'matchable'}`));
        console.log(ok(`Molten engine standalone BYOK supervisor: ${m.engineSupervisor ? 'injected' : 'matchable'}`));
        if (m.engineHttp11) console.log(ok('Molten engine http1.1 transport: forced'));
        else if (m.engineHttp11Anchor) console.log(ok(`Molten engine http1.1 transport: matchable (${m.engineHttp11Detail})`));
        else {
          console.log(fail(`Molten engine http1.1 transport: ${m.engineHttp11Error || 'AST target not found'}`));
          allOk = false;
        }
      } else {
        console.log(info('Molten engine not present (old layout, OK)'));
      }
    }
  } else {
    console.log(info('Molten renderer not present (pre-3.26.16, OK)'));
  }

  // 2. Signature bypass pattern
  if (existsSync(paths.extensionHostJs)) {
    const eh = readFileSync(paths.extensionHostJs, 'utf-8');
    const hasSigPattern = /if\(!\w\.valid\)/.test(eh);
    const alreadyBypassed = eh.includes('if(!1)') && !hasSigPattern;
    if (hasSigPattern || alreadyBypassed) {
      console.log(ok(`Sig bypass: ${alreadyBypassed ? 'already applied' : 'pattern found'}`));
    } else {
      console.log(fail('Sig bypass pattern not found'));
      allOk = false;
    }
  }

  // 3. Legacy Agent process: executable HTTP/1.1 router + WebSocket guard
  const alwaysLocalOk = checkAlwaysLocalPatch(paths, s => console.log(info(s)));
  if (!alwaysLocalOk) allOk = false;

  // 4. Independent Agent Host process (3.13+): semantic network target + no WebSocket
  console.log(info('[check] Verifying cursor-agent-host transport coverage...'));
  const agentHostOk = checkAgentHostPatch(paths, s => console.log(info(s)));
  if (!agentHostOk) allOk = false;

  // 5. Cursor 3.9+ singleton BYOK router/proxy target
  if (needsProxy39Patch(paths)) {
    console.log(info('[check] Verifying Cursor 3.9 singleton BYOK router/proxy patch target...'));
    const proxyOk = checkProxy39Patch(paths, s => console.log(info(s)));
    if (!proxyOk) allOk = false;
  } else {
    console.log(info('Cursor 3.9 singleton BYOK router/proxy patch not required'));
  }

  // 6. cursor-always-local main.js
  if (existsSync(paths.alwaysLocalMain)) {
    console.log(ok('cursor-always-local main.js found'));
  } else {
    console.log(fail('cursor-always-local main.js not found'));
    allOk = false;
  }

  console.log();
  if (allOk) {
    console.log(ok('All patch targets matchable'));
  } else {
    console.log(fail('Some targets not matchable — install may fail'));
    process.exitCode = 1;
  }
}
