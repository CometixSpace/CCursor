export function ToastContainer() {
  return (
    <div
      class="toast-container"
      {...{ 'x-show': '($store.app.toasts || []).length > 0' }}
      x-cloak
    >
      <template {...{ 'x-for': 't in ($store.app.toasts || [])', 'x-bind:key': 't.id' }}>
        <div
          class="toast"
          role="status"
          {...{
            'x-bind:class': '\'toast-\' + t.level',
            'x-on:click': '$store.app.dismissToast(t.id)',
          }}
          title="Click to dismiss"
        >
          <span class="toast-dot"></span>
          <span class="toast-text" x-text="t.text"></span>
        </div>
      </template>
    </div>
  )
}
