/**
 * Install 时释放默认资源到 ~/.ccursor/
 *
 * 释放内容:
 *   - routes.json         ← redirect 强制刷新为最新白名单; 已有文件时保留用户偏好 (byokMode / server / collector)
 *   - providers.json      ← DEFAULT_PROVIDERS (keep-if-exists:用户 API Key 不能丢)
 *   - models-catalog.json ← 从 installer 自带的 assets 复制 (models.dev 快照,强制覆盖)
 *
 * routes.json 的 redirect 强制刷新的理由:
 *   redirect 数组由我们主动编排,用户不应手改;每次 install 都会拿到最新白名单,
 *   保证新版扩展增删的方法/REST 路径能立即生效。
 *
 * 用户偏好保留 (update 即 uninstall + install, 每次升级都会走到这里):
 *   byokMode / server / collector 由运行时切换 (setByokMode / 设置面板) 维护。曾经整体重置回默认,
 *   结果每次升级都把用户关掉的 BYOK 重新打开、把改过的端口改回默认值 (因端口冲突改过端口的用户升级后直接不可用)。
 *   现在已有文件时保留这三项, 只按保留的 byokMode 重新生成 redirect; 不再读 Cursor 的认证库。
 *
 * byokMode 自动检测 (仅全新安装, 即 routes.json 不存在或无法解析时):
 *   读取 Cursor 的 state.vscdb, 如果 cursorAuth/accessToken 不存在或 onboarding
 *   未完成 → byokMode: 0 (OFF), 允许用户先完成登录/引导再手动开启 BYOK。
 *   已登录且引导完成 → byokMode: 1 (ON), 直接进入 BYOK 模式。
 */
import { existsSync, mkdirSync, writeFileSync, copyFileSync, readFileSync, renameSync, unlinkSync } from 'fs';
import { execFileSync } from 'child_process';
import { dirname, join } from 'path';
import { homedir } from 'os';
import { fileURLToPath } from 'url';
import {
  MODELS_CATALOG_FILE_NAME,
  PROVIDERS_FILE_NAME,
  ROUTES_FILE_NAME,
  WEB_TOOLS_FILE_NAME,
  DEFAULT_PROVIDERS,
  DEFAULT_ROUTES,
  DEFAULT_WEB_TOOLS,
  BASE_REDIRECT,
  DEFAULT_REDIRECT,
} from './defaults.js';
import { CCURSOR_DIR } from './routes.js';

function getCursorStateDbPath() {
  const home = homedir();
  switch (process.platform) {
    case 'darwin':
      return join(home, 'Library', 'Application Support', 'Cursor', 'User', 'globalStorage', 'state.vscdb');
    case 'win32':
      return join(process.env.APPDATA || join(home, 'AppData', 'Roaming'), 'Cursor', 'User', 'globalStorage', 'state.vscdb');
    case 'linux':
      return join(process.env.XDG_CONFIG_HOME || join(home, '.config'), 'Cursor', 'User', 'globalStorage', 'state.vscdb');
    default:
      return join(home, '.config', 'Cursor', 'User', 'globalStorage', 'state.vscdb');
  }
}

function detectByokMode(log) {
  const vscdb = getCursorStateDbPath();
  if (!existsSync(vscdb)) {
    log?.('  [detect] state.vscdb not found → byokMode: 0 (fresh Cursor)');
    return 0;
  }
  try {
    const query = "SELECT value FROM ItemTable WHERE key='cursorAuth/accessToken' LIMIT 1";
    // -readonly: 以只读方式打开 Cursor 正在使用的数据库, 不建 -wal/-shm、不争写锁
    const token = execFileSync('sqlite3', ['-readonly', vscdb, query], { encoding: 'utf-8', timeout: 5000 }).trim();
    if (!token || token.length < 10) {
      log?.('  [detect] no accessToken → byokMode: 0 (not logged in)');
      return 0;
    }
    const query2 = "SELECT value FROM ItemTable WHERE key='workbench.contrib.onboarding.browser.gettingStarted.contribution.ts.firsttime' LIMIT 1";
    const firsttime = execFileSync('sqlite3', ['-readonly', vscdb, query2], { encoding: 'utf-8', timeout: 5000 }).trim();
    if (firsttime === '' || firsttime === 'true') {
      log?.('  [detect] onboarding not completed → byokMode: 0');
      return 0;
    }
    log?.('  [detect] logged in + onboarding done → byokMode: 1');
    return 1;
  } catch (e) {
    log?.(`  [detect] sqlite3 failed: ${e.message} → byokMode: 1 (fallback)`);
    return 1;
  }
}

/** 与 Cursor++ routesStore.normalizeByokMode 一致: 0 / false / 'off' → 0, 其余 → 1 */
function normalizeByokMode(value) {
  return value === 0 || value === false || value === 'off' ? 0 : 1;
}

/**
 * 读取已有 routes.json 的用户偏好; 文件不存在或无法解析返回 null (按全新安装处理)。
 * 字段兜底与 Cursor++ routesStore.withFallback 一致。
 */
function readRoutesPreferences(log) {
  const dest = join(CCURSOR_DIR, ROUTES_FILE_NAME);
  if (!existsSync(dest)) return null;
  let loaded;
  try {
    loaded = JSON.parse(readFileSync(dest, 'utf-8'));
  }
  catch (e) {
    log?.(`  [routes] existing routes.json unreadable (${e.message}) → treated as fresh install`);
    return null;
  }
  if (!loaded || typeof loaded !== 'object') return null;
  return {
    $schemaVersion: loaded.$schemaVersion ?? DEFAULT_ROUTES.$schemaVersion,
    byokMode: normalizeByokMode(loaded.byokMode),
    server: {
      host: loaded.server?.host ?? DEFAULT_ROUTES.server.host,
      port: loaded.server?.port ?? DEFAULT_ROUTES.server.port,
    },
    collector: {
      host: loaded.collector?.host ?? DEFAULT_ROUTES.collector.host,
      port: loaded.collector?.port ?? DEFAULT_ROUTES.collector.port,
    },
  };
}

function release(filename, content, log, { force = false } = {}) {
  const dest = join(CCURSOR_DIR, filename);
  if (!force && existsSync(dest)) {
    log?.(`  ${filename} already exists, keep`);
    return false;
  }
  const existed = existsSync(dest);
  writeFileSync(dest, JSON.stringify(content, null, 2) + '\n', 'utf-8');
  log?.(`  ${filename} ${existed ? 'overwritten' : 'released'}`);
  return true;
}

// 打包后 __dirname 指向 cli.cjs 所在目录 (installer/dist/),
// 与之同级存放 models-catalog.json (esbuild.js 构建时复制)。
// 开发模式从 src/ 以 ESM 直接跑时 fallback 到 import.meta.url → src/../assets/
function getScriptDir() {
  if (typeof __dirname === 'string') return __dirname;
  try {
    return dirname(fileURLToPath(import.meta.url));
  } catch {
    return process.cwd();
  }
}

function resolveAssetPath(filename) {
  const dir = getScriptDir();
  const candidates = [
    join(dir, filename),                  // bundled: dist/<file>
    join(dir, '..', 'assets', filename),  // dev: src/../assets/<file>
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

function countCatalogModels(buf) {
  try {
    const raw = JSON.parse(buf.toString('utf-8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    let providers = 0;
    let models = 0;
    for (const prov of Object.values(raw)) {
      if (!prov || typeof prov !== 'object' || !prov.models || typeof prov.models !== 'object') continue;
      let provModels = 0;
      for (const m of Object.values(prov.models)) {
        if (m && typeof m === 'object' && typeof m.limit?.context === 'number') provModels++;
      }
      if (provModels > 0) {
        providers++;
        models += provModels;
      }
    }
    return { providers, models };
  } catch {
    return null;
  }
}

function copyAsset(filename, log, { force = false } = {}) {
  const dest = join(CCURSOR_DIR, filename);
  const existed = existsSync(dest);
  if (!force && existed) {
    log?.(`  ${filename} already exists, keep`);
    return false;
  }
  const src = resolveAssetPath(filename);
  if (!src) {
    log?.(`  ${filename} asset not bundled, skip`);
    return false;
  }
  const srcBuf = readFileSync(src);
  const size = (srcBuf.length / 1024).toFixed(1);
  const nextStats = filename === MODELS_CATALOG_FILE_NAME ? countCatalogModels(srcBuf) : null;

  let prevStats = null;
  if (existed) {
    try {
      const destBuf = readFileSync(dest);
      if (destBuf.equals(srcBuf)) {
        const meta = nextStats ? `${nextStats.providers} providers / ${nextStats.models} models, ` : '';
        log?.(`  ${filename} already up to date (${meta}${size} KB)`);
        return false;
      }
      if (filename === MODELS_CATALOG_FILE_NAME) prevStats = countCatalogModels(destBuf);
    } catch {
      // 目标文件不可读时直接覆盖修复
    }
  }

  // 原子替换 (tmp + rename), 避免正在运行的 Cursor 读到写到一半的 JSON
  const tmp = `${dest}.tmp.${process.pid}.${Date.now()}`;
  try {
    copyFileSync(src, tmp);
    renameSync(tmp, dest);
  } catch (e) {
    try { unlinkSync(tmp); } catch {}
    throw e;
  }

  if (nextStats) {
    const detail = prevStats
      ? `${prevStats.providers}/${prevStats.models} → ${nextStats.providers}/${nextStats.models} models, ${size} KB`
      : `${nextStats.providers} providers / ${nextStats.models} models, ${size} KB`;
    log?.(`  ${filename} ${existed ? 'updated' : 'released'} (${detail})`);
  } else {
    log?.(`  ${filename} ${existed ? 'updated' : 'released'} (${size} KB)`);
  }
  return true;
}

/**
 * 单独同步内置 models-catalog.json 到 ~/.ccursor/ (原子覆盖替换)。
 * 供已安装状态下重跑 `ccursor install` 时也能拿到新版安装包自带的模型库。
 */
export function syncBundledCatalog(log) {
  mkdirSync(CCURSOR_DIR, { recursive: true });
  return copyAsset(MODELS_CATALOG_FILE_NAME, log, { force: true });
}

export function releaseDefaults(log) {
  log?.('[defaults] Releasing to ~/.ccursor/...');
  mkdirSync(CCURSOR_DIR, { recursive: true });

  const kept = readRoutesPreferences(log);
  const base = kept ?? { ...DEFAULT_ROUTES, byokMode: detectByokMode(log) };
  if (kept)
    log?.(`  [routes] keeping byokMode=${kept.byokMode}, server ${kept.server.host}:${kept.server.port}; redirect refreshed`);
  const routes = {
    $schemaVersion: base.$schemaVersion,
    byokMode: base.byokMode,
    server: base.server,
    collector: base.collector,
    redirect: base.byokMode ? [...DEFAULT_REDIRECT] : [...BASE_REDIRECT],
  };
  release(ROUTES_FILE_NAME, routes, log, { force: true });
  release(PROVIDERS_FILE_NAME, DEFAULT_PROVIDERS, log);
  release(WEB_TOOLS_FILE_NAME, DEFAULT_WEB_TOOLS, log);
  copyAsset(MODELS_CATALOG_FILE_NAME, log, { force: true });

  log?.('[defaults] Done');
}
