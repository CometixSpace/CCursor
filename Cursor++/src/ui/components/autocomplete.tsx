/** Autocomplete 下拉浮层 — 区分 loading 与 0 命中空态 */
export function Autocomplete() {
  return (
    <div
      class="autocomplete-list"
      x-show="$store.app.ac && $store.app.ac.pid === p.id && $store.app.ac.mid === (m._rowKey || m.id)"
      x-cloak
    >
      <div class="ac-loading" x-show="$store.app.ac?.loading">
        <span class="ac-spinner"></span>
      </div>
      <div
        class="ac-empty"
        x-show="!$store.app.ac?.loading && !($store.app.ac?.results?.length)"
      >
        <div>No catalog matches — enter any custom model ID</div>
        <button
          type="button"
          class="ac-refresh-link"
          x-bind:disabled="!!$store.app.catalogRefreshing"
          {...{ 'x-on:mousedown.prevent': '$store.app.refreshCatalog()' }}
        >
          <span x-text="$store.app.catalogRefreshing ? 'Updating catalog...' : 'Update model catalog'"></span>
        </button>
      </div>
      <template x-for="(r, i) in ($store.app.ac?.results || [])" x-bind:key="r.id + '-' + i">
        <div
          class="autocomplete-item"
          x-bind:class="{ 'selected': i === $store.app.ac?.selected }"
          {...{ 'x-on:mousedown.prevent': '$store.app.applyCatalogEntry(p.id, m._rowKey || m.id, r)' }}
        >
          <div class="ac-name">
            <span x-text="r.name"></span>
            <span class="ac-provider" x-text="r.providerName"></span>
          </div>
          <div class="ac-id" x-text="r.id"></div>
          <div
            class="ac-meta"
            x-text="$store.app.fmtCtx(r.contextLimit) + (r.outputLimit ? ' / ' + $store.app.fmtCtx(r.outputLimit) + ' out' : '') + (r.reasoning ? ' · Thinking' : '') + (r.toolCall ? ' · Agent' : '') + (r.hasImages ? ' · Images' : '')"
          >
          </div>
        </div>
      </template>
    </div>
  )
}
