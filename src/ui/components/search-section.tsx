import { CustomSelect } from './custom-select'
import { IconEye, IconEyeOff, IconGlobe } from './icons'
import { Modal } from './modal'

const SEARCH_PROVIDERS = [
  { type: 'duckduckgo', name: 'DuckDuckGo', needsKey: false, hint: 'Free, no API key needed' },
  { type: 'exa', name: 'Exa', needsKey: true, hint: 'Semantic search — 1,000 free/month' },
  { type: 'tavily', name: 'Tavily', needsKey: true, hint: 'LLM-optimized — 1,000 free/month' },
  { type: 'brave', name: 'Brave Search', needsKey: true, hint: 'Independent index — ~1,000 free/month' },
  { type: 'jina', name: 'Jina', needsKey: true, hint: 'Full content extraction — 10M free tokens' },
  { type: 'firecrawl', name: 'Firecrawl', needsKey: true, hint: 'Scrape + search — self-hostable' },
  { type: 'serper', name: 'Serper', needsKey: true, hint: 'Google Search API' },
  { type: 'bocha', name: 'Bocha', needsKey: true, hint: 'Web search with summaries' },
  { type: 'searxng', name: 'SearXNG', needsKey: false, hint: 'Self-hosted metasearch — Base URL required' },
] as const

const FETCH_PROVIDERS = [
  { type: 'builtin', name: 'Built-in (supermarkdown)', hint: 'Local HTML→Markdown, zero config' },
  { type: 'jina', name: 'Jina Reader', hint: 'r.jina.ai — handles JS-rendered pages' },
  { type: 'firecrawl', name: 'Firecrawl', hint: 'Scrape API — self-hostable' },
] as const

export function WebToolsButton() {
  return (
    <button
      type="button"
      class="btn-sm secondary webtools-btn"
      x-on:click="$store.app.openWebTools()"
      title="Configure web search and fetch providers"
    >
      <IconGlobe size={12} />
      <span>Web</span>
      <span
        class="count-badge"
        x-show="$store.app.webToolsActiveCount > 0"
        x-text="$store.app.webToolsActiveCount"
      >
      </span>
    </button>
  )
}

export function WebToolsDialog() {
  const tabs = (
    <div class="wt-tabs">
      <button
        type="button"
        class="wt-tab"
        x-bind:class="{ active: $store.app.webToolsTab === 'search' }"
        x-on:click="$store.app.webToolsTab = 'search'"
      >
        Search
      </button>
      <button
        type="button"
        class="wt-tab"
        x-bind:class="{ active: $store.app.webToolsTab === 'fetch' }"
        x-on:click="$store.app.webToolsTab = 'fetch'"
      >
        Fetch
      </button>
    </div>
  )

  const footer = (
    <div class="search-dialog-actions">
      <button type="button" class="btn-sm ghost" x-on:click="$store.app.closeWebTools()">Cancel</button>
      <button type="button" class="btn-sm" x-on:click="$store.app.saveWebTools()">Save</button>
    </div>
  )

  return (
    <Modal
      showExpr="$store.app.webToolsOpen"
      closeExpr="$store.app.closeWebTools()"
      title="Web Tools"
      headerExtra={tabs}
      footer={footer}
    >
      {/* ── Search Tab ── */}
      <div x-show="$store.app.webToolsTab === 'search'">
        <div class="search-providers">
          {SEARCH_PROVIDERS.map(sp => (
            <div class="search-provider-card" key={sp.type}>
              <div class="search-provider-row">
                <div class="search-provider-info">
                  <span class="search-provider-name">{sp.name}</span>
                  <span class="search-provider-hint">{sp.hint}</span>
                </div>
                <label class="qs-switch">
                  <input
                    type="checkbox"
                    x-bind:checked={`$store.app.isSearchProviderEnabled('${sp.type}')`}
                    x-on:change={`$store.app.toggleSearchProvider('${sp.type}', $event.target.checked)`}
                  />
                  <span class="qs-switch-track"></span>
                  <span class="qs-switch-knob"></span>
                </label>
              </div>
              {(sp.needsKey || sp.type === 'searxng') && (
                <div class="search-provider-key" x-show={`$store.app.isSearchProviderEnabled('${sp.type}')`} x-cloak>
                  <div class="input-reveal" x-data="{ show: false }">
                    <input
                      x-bind:type="show ? 'text' : 'password'"
                      placeholder={sp.needsKey ? 'API Key' : 'API Key (optional)'}
                      x-effect={`if(document.activeElement !== $el) $el.value = $store.app.getSearchProviderKey('${sp.type}')`}
                      x-on:input={`$store.app.setSearchProviderKey('${sp.type}', $event.target.value)`}
                      autocomplete="off"
                    />
                    <button type="button" class="reveal-btn" x-on:click="show = !show" title="Toggle visibility">
                      <span x-show="!show"><IconEye size={13} /></span>
                      <span x-show="show" x-cloak><IconEyeOff size={13} /></span>
                    </button>
                  </div>
                  {(sp.type === 'firecrawl' || sp.type === 'searxng') && (
                    <input
                      type="text"
                      class="wt-sub-input"
                      placeholder={sp.type === 'searxng' ? 'Base URL (required, https://...)' : 'Base URL (optional, default: api.firecrawl.dev)'}
                      x-effect={`if(document.activeElement !== $el) $el.value = $store.app.getSearchProviderBaseUrl('${sp.type}')`}
                      x-on:input={`$store.app.setSearchProviderBaseUrl('${sp.type}', $event.target.value)`}
                    />
                  )}
                </div>
              )}
            </div>
          ))}
          <div class="search-options">
            <label class="check" title="Search all enabled providers in parallel and merge results">
              <input
                type="checkbox"
                x-bind:checked="$store.app.webTools?.search?.parallel === true"
                x-on:change="$store.app.setSearchOption('parallel', $event.target.checked)"
              />
              <span>Parallel Search</span>
            </label>
            <div class="search-max-results">
              <span>Max</span>
              <div class="wt-max-select">
                <CustomSelect
                  compact
                  valueExpr="String($store.app.webTools?.search?.maxResults || 5)"
                  changeExpr="$store.app.setSearchOption('maxResults', Number($value))"
                  options={[
                    { value: '5', label: '5' },
                    { value: '10', label: '10' },
                    { value: '15', label: '15' },
                    { value: '20', label: '20' },
                    { value: '25', label: '25' },
                  ]}
                />
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* ── Fetch Tab ── */}
      <div x-show="$store.app.webToolsTab === 'fetch'" x-cloak>
        <div class="fetch-providers">
          {FETCH_PROVIDERS.map(fp => (
            <div class="fetch-provider-card" key={fp.type}>
              <label class="fetch-provider-row">
                <input
                  type="radio"
                  name="fetch-provider"
                  value={fp.type}
                  x-bind:checked={`$store.app.webTools?.fetch?.provider === '${fp.type}'`}
                  x-on:change={`$store.app.setFetchProvider('${fp.type}')`}
                />
                <span class="search-provider-name">{fp.name}</span>
              </label>
              <div class="fetch-provider-hint">{fp.hint}</div>
              {fp.type === 'jina' && (
                <div class="search-provider-key" x-show="$store.app.webTools?.fetch?.provider === 'jina'" x-cloak>
                  <div class="input-reveal" x-data="{ show: false }">
                    <input
                      x-bind:type="show ? 'text' : 'password'"
                      placeholder="API Key (optional)"
                      x-effect="if(document.activeElement !== $el) $el.value = $store.app.webTools?.fetch?.jina?.apiKey || ''"
                      x-on:input="$store.app.setFetchKey('jina', 'apiKey', $event.target.value)"
                      autocomplete="off"
                    />
                    <button type="button" class="reveal-btn" x-on:click="show = !show" title="Toggle visibility">
                      <span x-show="!show"><IconEye size={13} /></span>
                      <span x-show="show" x-cloak><IconEyeOff size={13} /></span>
                    </button>
                  </div>
                </div>
              )}
              {fp.type === 'firecrawl' && (
                <div class="search-provider-key" x-show="$store.app.webTools?.fetch?.provider === 'firecrawl'" x-cloak>
                  <div class="input-reveal" x-data="{ show: false }">
                    <input
                      x-bind:type="show ? 'text' : 'password'"
                      placeholder="API Key"
                      x-effect="if(document.activeElement !== $el) $el.value = $store.app.webTools?.fetch?.firecrawl?.apiKey || ''"
                      x-on:input="$store.app.setFetchKey('firecrawl', 'apiKey', $event.target.value)"
                      autocomplete="off"
                    />
                    <button type="button" class="reveal-btn" x-on:click="show = !show" title="Toggle visibility">
                      <span x-show="!show"><IconEye size={13} /></span>
                      <span x-show="show" x-cloak><IconEyeOff size={13} /></span>
                    </button>
                  </div>
                  <input
                    type="text"
                    class="wt-sub-input"
                    placeholder="Base URL (optional, default: api.firecrawl.dev)"
                    x-effect="if(document.activeElement !== $el) $el.value = $store.app.webTools?.fetch?.firecrawl?.baseUrl || ''"
                    x-on:input="$store.app.setFetchKey('firecrawl', 'baseUrl', $event.target.value)"
                  />
                </div>
              )}
            </div>
          ))}
        </div>
      </div>
    </Modal>
  )
}
