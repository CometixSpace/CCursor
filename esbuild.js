import esbuild from 'esbuild';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(__dirname, 'package.json'), 'utf-8'));

const CATALOG_URL = 'https://models.dev/api.json';
const CATALOG_MIN_PROVIDERS = 5;
const CATALOG_MIN_MODELS = 50;

function summarizeCatalog(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  let providerCount = 0;
  let modelCount = 0;
  for (const prov of Object.values(raw)) {
    if (!prov || typeof prov !== 'object' || !prov.models || typeof prov.models !== 'object') continue;
    let provModels = 0;
    for (const m of Object.values(prov.models)) {
      if (m && typeof m === 'object' && typeof m.limit?.context === 'number') provModels++;
    }
    if (provModels > 0) {
      providerCount++;
      modelCount += provModels;
    }
  }
  return { providerCount, modelCount };
}

async function syncModelsCatalogAsset(assetPath) {
  if (process.env.SKIP_CATALOG_SYNC === '1') {
    console.log('[build] SKIP_CATALOG_SYNC=1 — keeping existing assets/models-catalog.json');
    return;
  }
  try {
    const resp = await fetch(CATALOG_URL, {
      headers: { Accept: 'application/json', 'User-Agent': `ccursor-build/${pkg.version}` },
      signal: AbortSignal.timeout(20_000),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
    const text = await resp.text();
    const parsed = JSON.parse(text);
    const stats = summarizeCatalog(parsed);
    if (!stats || stats.providerCount < CATALOG_MIN_PROVIDERS || stats.modelCount < CATALOG_MIN_MODELS) {
      throw new Error(`unexpected catalog payload (${stats?.providerCount ?? 0} providers / ${stats?.modelCount ?? 0} models)`);
    }
    mkdirSync(dirname(assetPath), { recursive: true });
    const tmp = `${assetPath}.tmp.${process.pid}`;
    try {
      writeFileSync(tmp, text, 'utf-8');
      renameSync(tmp, assetPath);
    } catch (e) {
      try { unlinkSync(tmp); } catch {}
      throw e;
    }
    console.log(
      '[build] synced models-catalog.json from models.dev (%d providers / %d models, %s KB)',
      stats.providerCount,
      stats.modelCount,
      (Buffer.byteLength(text, 'utf-8') / 1024).toFixed(1),
    );
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    if (!existsSync(assetPath)) {
      throw new Error(`Failed to fetch models-catalog.json and no local fallback exists: ${reason}`);
    }
    console.warn('[build] [WARN] models.dev sync failed (%s) — falling back to existing assets/models-catalog.json', reason);
  }
}

// 1. Bundle
await esbuild.build({
  entryPoints: ['src/cli.js'],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node18',
  outfile: 'dist/cli.cjs',
  minify: false,
  banner: {
    js: '#!/usr/bin/env node',
  },
  external: ['acorn'],
  define: {
    'process.env.CURSOR2PLUS_VERSION': JSON.stringify(pkg.version),
  },
});

console.log('[build] dist/cli.cjs (%s KB)', (readFileSync('dist/cli.cjs').length / 1024).toFixed(1));

// 2. Refresh & copy assets (models catalog) as sibling files — avoids bloating cli.cjs bundle
mkdirSync('dist', { recursive: true });
await syncModelsCatalogAsset(join(__dirname, 'assets', 'models-catalog.json'));

const ASSETS = ['models-catalog.json'];
for (const asset of ASSETS) {
  const src = join(__dirname, 'assets', asset);
  const dest = join(__dirname, 'dist', asset);
  copyFileSync(src, dest);
  console.log('[build] copied asset → dist/%s (%s KB)', asset, (readFileSync(dest).length / 1024).toFixed(1));
}

console.log('[build] done');
