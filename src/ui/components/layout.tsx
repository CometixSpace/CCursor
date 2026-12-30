/**
 * Root layout — Hono JSX 生成完整 HTML, 内嵌 Alpine 指令 + webview JS
 */
import { Banner } from './banner'
import { Footer } from './footer'
import { IconPlus } from './icons'
import { Providers } from './providers'
import { WebToolsButton, WebToolsDialog } from './search-section'
import { Server } from './server'
import { styles } from './styles'
import { ToastContainer } from './toast'

function Layout({ webviewJs, codiconUri }: { webviewJs: string, codiconUri?: string }) {
  const codiconCss = codiconUri
    ? `@font-face { font-family: 'codicon'; font-display: block; src: url('${codiconUri}') format('truetype'); }`
    : ''

  return (
    <html>
      <head>
        <meta charset="UTF-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        <style>{codiconCss + styles}</style>
      </head>
      <body x-data>
        <div class="panel-root">
          <section class="status-card" x-show="$store.app.state" x-cloak>
            <Banner />
            <Server />
          </section>

          <div class="section-bar">
            <div class="section-heading">
              <span>Providers</span>
              <span class="section-count" x-text="$store.app.providers.length"></span>
            </div>
            <div class="section-actions">
              <WebToolsButton />
              <button
                type="button"
                class="btn-sm primary-soft"
                x-on:click="$store.app.addProvider()"
                title="Add a new provider"
              >
                <IconPlus size={12} />
                <span>Add</span>
              </button>
            </div>
          </div>

          <Providers />

          <Footer />
        </div>

        <WebToolsDialog />
        <ToastContainer />

        <script dangerouslySetInnerHTML={{ __html: webviewJs }} />
      </body>
    </html>
  )
}

/** 生成完整 HTML 字符串 (extension host 侧调用) */
export function renderHtml(webviewJs: string, codiconUri?: string): string {
  const html = (<Layout webviewJs={webviewJs} codiconUri={codiconUri} />).toString()
  return `<!DOCTYPE html>${html}`
}
