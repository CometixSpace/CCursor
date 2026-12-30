/** 顶部统一状态卡 — Server 状态行 */
export function Server() {
  return (
    <div class="status-row status-row-server">
      <div class="status-server-info">
        <span
          class="status-dot"
          x-bind:class="{ 'dot-online': $store.app.serverStatusKind === 'online', 'dot-warn': $store.app.serverStatusKind === 'warn', 'dot-offline': $store.app.serverStatusKind === 'offline' }"
        >
        </span>
        <span class="status-server-text" x-text="$store.app.serverLabel"></span>
      </div>
      <button
        type="button"
        class="btn-sm secondary"
        x-show="!$store.app.isEmbedded && ($store.app.state?.server === 'local' || $store.app.state?.server === 'offline')"
        x-text="$store.app.state?.server === 'local' ? 'Stop' : 'Start'"
        x-bind:disabled="$store.app.state?.serverIssue === 'port_occupied'"
        x-bind:title="$store.app.state?.serverIssue === 'port_occupied' ? 'Port is occupied by another process' : ''"
        x-on:click="$store.app.post('toggleServer')"
      >
      </button>
    </div>
  )
}
