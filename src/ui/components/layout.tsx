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

export interface RenderHtmlOptions {
  embedMode?: 'settings'
  panelToken?: string
}

function Layout({
  webviewJs,
  codiconUri,
  embedMode,
  panelToken,
}: {
  webviewJs: string
  codiconUri?: string
  embedMode?: 'settings'
  panelToken?: string
}) {
  const codiconCss = codiconUri
    ? `@font-face { font-family: 'codicon'; font-display: block; src: url('${codiconUri}') format('truetype'); }`
    : ''
  const isEmbed = embedMode === 'settings'
  const bootScript = isEmbed
    ? `window.__BYOK_PANEL_BOOT__=${JSON.stringify({ embed: true, token: panelToken || '' })};`
    : ''

  return (
    <html>
      <head>
        <meta charset="UTF-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1.0" />
        <style>{codiconCss + styles}</style>
      </head>
      <body class={isEmbed ? 'embed-settings' : undefined} x-data>
        <div class="panel-root">
          {isEmbed && (
            <header class="embed-header">
              <h1 class="embed-title">Cursor++ BYOK</h1>
              <p class="embed-desc">Configure custom LLM providers, model capabilities, and web tools.</p>
            </header>
          )}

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

        {bootScript && <script dangerouslySetInnerHTML={{ __html: bootScript }} />}
        <script dangerouslySetInnerHTML={{ __html: webviewJs }} />
      </body>
    </html>
  )
}

/** 生成完整 HTML 字符串 (extension host 与嵌入式 HTTP panel 共用) */
export function renderHtml(webviewJs: string, codiconUri?: string, options?: RenderHtmlOptions): string {
  const html = (
    <Layout
      webviewJs={webviewJs}
      codiconUri={codiconUri}
      embedMode={options?.embedMode}
      panelToken={options?.panelToken}
    />
  ).toString()
  return `<!DOCTYPE html>${html}`
}
