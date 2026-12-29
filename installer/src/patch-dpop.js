/**
 * DPoP software-key patch (Cursor 3.35+ / Grok Build 3.35+)
 *
 * 3.35 起安装包首次在 `resources/app/node_modules/` 自带 `@anysphere/auth-{win32,darwin,linux}`
 * (3.34 及以前没有), 主进程 `out/main.js` 的 `cursorDpopKeyMainService` 因此从「软件 WebCrypto
 * P-256 密钥」切换到「硬件密钥」:
 *   - Windows: `windows-tpm` / `windows-ksp` (CNG / TPM 2.0)
 *   - macOS:   `macos-secure-enclave` / `macos-secure-enclave-blob` / `macos-keychain`
 *   - Linux:   `linux-tpm2`
 *
 * 3.35 / 3.36 的硬件密钥只在「创建时失败」才回退软件密钥; 如果密钥创建成功、但首次签名失败
 * (如 3.35 Intel Mac 的 `macos-secure-enclave-blob` "restore: malformed public key", 或 Windows
 * CNG/TPM 不可用 / 3.36 命名管道校验失败), 登录轮询直接返回 key-gone / invalid-key, 登录失败.
 * 3.34 因为 app/node_modules 里没有硬件 addon, 一直走软件密钥, 所以没有这个问题.
 *
 * 修复: 打补丁让 3.35+ 的 `createKey()` 走软件密钥 (与 3.36 官方 `desktop_dpop_force_software_keys`
 * 门控等价的强制版) — 只影响新创建的密钥, 已存量的 hardware-p256 密钥仍由 loadSigner 正常加载.
 *
 * 锚点 (各版本唯一命中):
 *   3.35.x: `function uqt(){const e=sqt();return{keyStore:e,hardwareProviderAvailable:`
 *           → 工厂调用加 `{preferSoftware:!0}`
 *   3.36.x: `this.storage.get(f7,-1)!=="true"?await this.material.keyStore.createKey()`
 *           → 条件恒假, 走 softwareKeyStore 分支 (fallbackReason: software-requested)
 *
 * 没有硬件 addon 的版本 (<=3.34) 不需要此补丁.
 * out/main.js 不在 product.json checksums 里, 不需要更新 checksum.
 */
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { createBackup } from './backup.js';

const TAG = 'dpop';
export const DPOP_SOFTWARE_MARKER = 'BYOK-DPOP-SOFTWARE';

// 3.35.x: node-dpop.ts 的 keyStore 工厂包装 (uqt 等), createKey 支持 preferSoftware 选项
const FACTORY_RE = /function ([A-Za-z_$][\w$]*)\(\)\{const ([A-Za-z_$][\w$]*)=([A-Za-z_$][\w$]*)\(\);return\{keyStore:\2,hardwareProviderAvailable:/;
// 3.36.x: cursorDpopKeyMainService.createKey 读取 cursorAuth/dpopForceSoftwareKeys 存储开关
const STORAGE_GATE_RE = /this\.storage\.get\([A-Za-z_$][\w$]*,-1\)!=="true"\?await this\.material\.keyStore\.createKey\(\)/;

const HARDWARE_ADDON_DIRS = [
  join('node_modules', '@anysphere', 'auth-win32'),
  join('node_modules', '@anysphere', 'auth-darwin'),
  join('node_modules', '@anysphere', 'auth-linux'),
];

export function getDpopMainJsPath(paths) {
  return paths.mainJs || join(paths.appRoot, 'out', 'main.js');
}

/** 是否带硬件 DPoP addon (3.35+ 才会把 @anysphere/auth-* 放进 app/node_modules) */
export function hasHardwareDpopAddon(paths) {
  return HARDWARE_ADDON_DIRS.some(rel => existsSync(join(paths.appRoot, rel)));
}

/** 是否需要此补丁: 带硬件 addon 且有 out/main.js */
export function needsDpopPatch(paths) {
  return hasHardwareDpopAddon(paths) && existsSync(getDpopMainJsPath(paths));
}

function tryPatchSource(source) {
  if (source.includes(DPOP_SOFTWARE_MARKER)) {
    return { source, changed: false, anchor: 'already-patched' };
  }
  if (STORAGE_GATE_RE.test(source)) {
    const patched = source.replace(
      STORAGE_GATE_RE,
      m => `/* ${DPOP_SOFTWARE_MARKER} */!1?await this.material.keyStore.createKey()`,
    );
    return { source: patched, changed: true, anchor: 'storage-gate' };
  }
  if (FACTORY_RE.test(source)) {
    const patched = source.replace(
      FACTORY_RE,
      (_m, fn, local, factory) =>
        `function ${fn}(){/* ${DPOP_SOFTWARE_MARKER} */const ${local}=${factory}({preferSoftware:!0});return{keyStore:${local},hardwareProviderAvailable:`,
    );
    return { source: patched, changed: true, anchor: 'factory-prefer-software' };
  }
  return { source, changed: false, anchor: null };
}

export function inspectDpopPatch(paths) {
  const mainJs = getDpopMainJsPath(paths);
  const required = needsDpopPatch(paths);
  const result = {
    present: existsSync(mainJs),
    required,
    patched: false,
    anchor: null,
    errors: [],
  };
  if (!result.present) return result;
  let source = '';
  try { source = readFileSync(mainJs, 'utf-8'); }
  catch (error) { result.errors.push(error.message); return result; }
  const planned = tryPatchSource(source);
  result.patched = source.includes(DPOP_SOFTWARE_MARKER);
  result.anchor = planned.anchor;
  return result;
}

export function isDpopPatched(paths) {
  const r = inspectDpopPatch(paths);
  return !r.required || r.patched;
}

export function patchDpop(paths, log) {
  if (!hasHardwareDpopAddon(paths)) {
    log?.('[dpop] hardware DPoP addon not present (pre-3.35), software key already used — skipping');
    return false;
  }
  const mainJs = getDpopMainJsPath(paths);
  if (!existsSync(mainJs)) {
    log?.('[dpop] out/main.js not found — skipping');
    return false;
  }
  const source = readFileSync(mainJs, 'utf-8');
  if (source.includes(DPOP_SOFTWARE_MARKER)) {
    log?.('[dpop] software DPoP key patch already applied');
    return false;
  }
  const planned = tryPatchSource(source);
  if (!planned.changed) {
    log?.('[dpop] WARNING: DPoP key anchor not found — hardware key fallback patch skipped');
    return false;
  }
  createBackup(mainJs, TAG, log);
  writeFileSync(mainJs, planned.source);
  log?.(`  DPoP sign-in/renewal keys forced to software signer (${planned.anchor})`);
  return true;
}

export function getDpopBackupTargets(paths) {
  const mainJs = getDpopMainJsPath(paths);
  return existsSync(mainJs) ? [mainJs] : [];
}
