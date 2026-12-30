/** 顶部统一状态卡 — BYOK 模式行 */
export function Banner() {
  return (
    <div class="status-row status-row-primary">
      <div class="status-info">
        <div class="status-title-line">
          <span
            class="status-dot"
            x-bind:class="$store.app.state?.byokMode ? 'dot-on' : 'dot-muted'"
          >
          </span>
          <span class="status-title" x-text="$store.app.state?.byokMode ? 'BYOK Active' : 'Official Mode'"></span>
          <span
            class="version-pill"
            x-show="$store.app.state?.version"
            x-text="'v' + ($store.app.state?.version || '')"
          >
          </span>
        </div>
        <div
          class="status-sub"
          x-text="$store.app.state?.byokMode ? 'Routing requests to your providers' : 'Passing through to official Cursor'"
        >
        </div>
      </div>
      <button
        type="button"
        class="status-toggle-btn"
        x-bind:class="$store.app.state?.byokMode ? 'is-on' : 'is-off'"
        x-text="$store.app.state?.byokMode ? 'Turn Off' : 'Enable'"
        x-on:click="$store.app.post('setByokMode', { mode: $store.app.state?.byokMode ? 0 : 1 })"
      >
      </button>
    </div>
  )
}
