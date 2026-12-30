import { IconFile } from './icons'

/** 底部快捷配置入口 */
export function Footer() {
  return (
    <div class="footer">
      <button type="button" class="footer-link" x-on:click="$store.app.post('editRoutes')">
        <IconFile size={12} />
        <span>routes.json</span>
      </button>
      <button type="button" class="footer-link" x-on:click="$store.app.post('editProvidersJson')">
        <IconFile size={12} />
        <span>providers.json</span>
      </button>
    </div>
  )
}
