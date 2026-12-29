/**
 * ccursor install — 完整安装流程
 *
 * 顺序：
 *   0. 定位 Cursor 安装目录 + 预检
 *   1. 释放默认配置到 ~/.ccursor/
 *   2. 安装扩展到 extensions/cursor2plus/
 *   3. 注入 renderer hook (workbench.js)
 *   3b. 注入 molten renderer hook (Agents Window, 3.26.16+; molten/dist/renderer)
 *   4. 注入 always-local 拦截 + 签名绕过 + 优先加载 (extensionHostProcess.js)
 *   5. 注入 cursor-agent-host 独立 HTTP/1.1 transport 拦截并禁用 WebSocket
 *   5b. DPoP 软件密钥补丁 (3.35+ 硬件 addon 无签名期回退 → 强制走软件密钥, 修复登录 key-gone)
 *   6. Cursor 3.9+ always-local singleton BYOK router + HTTP/1.1 proxy 修补
 *   7. KaTeX CSS link 修补 (workbench.html)
 *   8. 提示重启
 */
import { existsSync, readFileSync } from 'fs';
import { findCursorPathsDetailed, formatDiagnostic } from './detect.js';
import { installExtension, isExtensionInstalled } from './extension-embed.js';
import { hasBackup } from './backup.js';
import { isInjectCurrent, isInjectPatched, patchInject } from './patch-inject.js';
import { getMoltenBackupTargets, isMoltenPatched, patchMolten } from './patch-molten.js';
import { inspectAlwaysLocalPatch, patchAlwaysLocal } from './patch-always-local.js';
import { getAgentHostBackupTargets, isAgentHostPatched, patchAgentHost } from './patch-agent-host.js';
import { getDpopBackupTargets, inspectDpopPatch, patchDpop } from './patch-dpop.js';
import { patchKatex } from './patch-katex.js';
import { patchProxy39, needsProxy39Patch, isProxy39Patched } from './patch-proxy-39.js';
// delete-fix 已移除 — 3.2.11 原生 tombstoneDeletedComposer 已覆盖
import { releaseDefaults } from './release-defaults.js';

const ok = msg => console.log(`\x1b[32m[OK]\x1b[0m ${msg}`);
const info = msg => console.log(`\x1b[34m[>]\x1b[0m ${msg}`);
const warn = msg => console.log(`\x1b[33m[!]\x1b[0m ${msg}`);
const fail = msg => console.log(`\x1b[31m[X]\x1b[0m ${msg}`);

export async function install() {
  info('Cursor++ BYOK Installer');
  console.log('');

  // 0. 定位 + 预检
  const { paths, diagnostic } = findCursorPathsDetailed();
  if (!paths) {
    fail('Cursor installation not found');
    console.log('');
    console.log(formatDiagnostic(diagnostic));
    console.log('');
    throw new Error('Cursor installation not found');
  }
  info(`Cursor: ${paths.appRoot}`);
  info(`Version: ${paths.cursorVersion}${paths.hasGlass ? ' (glass)' : ''}`);

  const extInstalled = isExtensionInstalled(paths);
  const desktopCode = existsSync(paths.workbenchJs) ? readFileSync(paths.workbenchJs, 'utf-8') : null;
  const glassCode = existsSync(paths.glassJs) ? readFileSync(paths.glassJs, 'utf-8') : null;
  const desktopPatched = desktopCode !== null && isInjectCurrent(desktopCode);
  const glassPatched = glassCode === null || isInjectCurrent(glassCode);
  const moltenPatched = isMoltenPatched(paths);
  const hookInjected = desktopPatched && glassPatched && moltenPatched;
  // 旧版 ccursor 注入的 hook (修订号过旧) 无法原地升级: 在改动任何文件之前提示走 update
  const hookOutdated = [desktopCode, glassCode].some(code => code !== null && isInjectPatched(code) && !isInjectCurrent(code));
  const alPatched = inspectAlwaysLocalPatch(paths).fullyPatched;
  const agentHostPatched = isAgentHostPatched(paths);
  const dpop = inspectDpopPatch(paths);
  const dpopOk = !dpop.required || dpop.patched;
  const proxy39Ok = !needsProxy39Patch(paths) || isProxy39Patched(paths);
  const agentHostBackups = getAgentHostBackupTargets(paths).some(file => hasBackup(file, 'agent-host'));
  const moltenBackups = getMoltenBackupTargets(paths).some(file => hasBackup(file));
  const dpopBackups = getDpopBackupTargets(paths).some(file => hasBackup(file, 'dpop'));
  const hasBackups = hasBackup(paths.workbenchJs) || hasBackup(paths.glassJs) || hasBackup(paths.alwaysLocalMain)
    || hasBackup(paths.alwaysLocalSingletonJs) || hasBackup(paths.extensionHostJs) || agentHostBackups || moltenBackups || dpopBackups;

  if (hookOutdated) {
    warn('Renderer hook was installed by an older ccursor and must be refreshed');
    warn('Run "ccursor update" to upgrade (uninstall + reinstall, restoring pristine files first)');
    return;
  }

  if (extInstalled && hookInjected && alPatched && agentHostPatched && dpopOk && proxy39Ok) {
    ok('Already fully installed');
    info('To reinstall, run "ccursor uninstall" first');
    return;
  }

  if (hasBackups && !extInstalled) {
    warn('Found backup files from a previous installation');
    warn('Run "ccursor uninstall" to clean up before reinstalling');
    return;
  }

  console.log('');

  // 1. 释放默认配置到 ~/.ccursor/ (尊重已有用户文件)
  releaseDefaults(info);

  // 2. 安装扩展
  installExtension(paths, info);

  // 3. Inject renderer hook
  patchInject(paths, info);

  // 3b. Molten renderer hook (Agents Window, 3.26.16+ gate molten_agents_window)
  patchMolten(paths, info);

  // 4. Always-local + sig bypass
  patchAlwaysLocal(paths, info);

  // 5. Independent Agent Host transport (3.13+)
  patchAgentHost(paths, info);

  // 5b. DPoP software key (3.35+ hardware addon has no sign-time fallback)
  patchDpop(paths, info);

  // 6. Cursor 3.9+ always-local singleton BYOK router + HTTP/1.1 proxy sync
  patchProxy39(paths, info);

  // 7. KaTeX CSS link (workbench.html + checksum)
  patchKatex(paths, info);

  console.log('');
  ok('Installation complete!');
  warn('Restart Cursor for changes to take effect.');
  info('Uninstall: npx @cometix/ccursor uninstall');
}
