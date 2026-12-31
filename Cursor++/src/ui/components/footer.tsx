import { IconDatabase, IconFile, IconRefresh } from './icons'

/** 底部资源库更新与快捷配置入口 */
export function Footer() {
  return (
    <div class="footer-stack">
      <div class="footer-catalog-row">
        <div class="footer-catalog-info" x-bind:title="$store.app.catalogTooltip">
          <IconDatabase size={12} />
          <span class="footer-catalog-label">Catalog</span>
          <span class="footer-catalog-meta" x-text="$store.app.catalogSummary"></span>
        </div>
        <button
          type="button"
          class="btn-xs secondary footer-catalog-btn"
          x-bind:disabled="!!$store.app.catalogRefreshing"
          x-on:click="$store.app.refreshCatalog()"
          title="Fetch latest model catalog from models.dev"
        >
          <span class="footer-catalog-icon" x-bind:class="{ 'icon-spin': $store.app.catalogRefreshing }">
            <IconRefresh size={11} />
          </span>
          <span x-text="$store.app.catalogRefreshing ? 'Updating...' : 'Update'"></span>
        </button>
      </div>
      <div class="footer">
        <button
          type="button"
          class="footer-link"
          x-bind:title="$store.app.isEmbedded ? 'Copy routes.json path' : 'Open routes.json in editor'"
          x-on:click="$store.app.post('editRoutes')"
        >
          <IconFile size={12} />
          <span>routes.json</span>
        </button>
        <button
          type="button"
          class="footer-link"
          x-bind:title="$store.app.isEmbedded ? 'Copy providers.json path' : 'Open providers.json in editor'"
          x-on:click="$store.app.post('editProvidersJson')"
        >
          <IconFile size={12} />
          <span>providers.json</span>
        </button>
      </div>
    </div>
  )
}
