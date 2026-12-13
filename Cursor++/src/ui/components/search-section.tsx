import type { SearchProviderOptions } from '../../server/data/defaults'
import { Modal } from './modal'

const FETCH_PROVIDERS = [
  { type: 'builtin', name: 'Built-in (supermarkdown)', hint: 'Convert HTML locally' },
  { type: 'jina', name: 'Jina Reader', hint: 'Read JavaScript-rendered pages' },
  { type: 'firecrawl', name: 'Firecrawl', hint: 'Hosted or self-hosted scraping' },
] as const

export function WebToolsButton() {
  return (
    <button
      class="search-btn"
      x-on:click="$store.app.openWebTools()"
      x-bind:disabled="!$store.app.state?.webTools || $store.app.webToolsSaving"
      title="Configure search and fetch providers"
    >
      Web Tools
    </button>
  )
}

function ProviderSelect({ option, label, choices }: { option: keyof SearchProviderOptions, label: string, choices: string[] }) {
  return (
    <label>
      {label}
      <select
        x-bind:value={`p.options?.${option} ?? ''`}
        x-on:change={`$store.app.setProviderOption(p, '${option}', $event.target.value)`}
      >
        <option value="">Adaptive</option>
        {choices.map(choice => <option key={choice} value={choice}>{choice}</option>)}
      </select>
    </label>
  )
}

function ProviderFields() {
  return (
    <div class="wt-fields">
      <input
        type="password"
        autocomplete="off"
        aria-label="Search API key"
        x-bind:placeholder="['jina', 'searxng'].includes(p.type) ? 'API Key (optional)' : 'API Key'"
        x-bind:required="!['jina', 'searxng'].includes(p.type)"
        x-model="p.apiKey"
      />
      <template x-if="['firecrawl', 'searxng'].includes(p.type)">
        <input
          type="url"
          aria-label="Search base URL"
          x-bind:placeholder="p.type === 'searxng' ? 'Base URL (required)' : 'Base URL (optional)'"
          x-bind:required="p.type === 'searxng'"
          x-model="p.baseUrl"
        />
      </template>
      <template x-if="p.type === 'exa'">
        <div class="wt-grid">
          <ProviderSelect label="Search type" option="exaType" choices={['auto', 'fast', 'neural', 'keyword', 'deep']} />
          <ProviderSelect label="Livecrawl" option="exaLivecrawl" choices={['fallback', 'preferred', 'always', 'never']} />
        </div>
      </template>
      <template x-if="p.type === 'tavily'">
        <div class="wt-grid">
          <label>
            Search depth
            <select x-bind:value="p.options?.tavilyDepth ?? 'basic'" x-on:change="$store.app.setProviderOption(p, 'tavilyDepth', $event.target.value)">
              <option value="basic">Basic</option>
              <option value="advanced">Advanced</option>
            </select>
          </label>
          <label class="check">
            <input type="checkbox" x-bind:checked="p.options?.tavilyIncludeAnswer !== false" x-on:change="$store.app.setProviderOption(p, 'tavilyIncludeAnswer', $event.target.checked)" />
            Include answer
          </label>
        </div>
      </template>
      <template x-if="p.type === 'jina'">
        <label class="check">
          <input type="checkbox" x-bind:checked="p.options?.jinaFullContent" x-on:change="$store.app.setProviderOption(p, 'jinaFullContent', $event.target.checked)" />
          Extract full content
        </label>
      </template>
      <template x-if="p.type === 'serper'">
        <div class="wt-grid">
          <label>
            Country (gl)
            <input type="text" placeholder="us" x-bind:value="p.options?.serperGl ?? ''" x-on:input="$store.app.setProviderOption(p, 'serperGl', $event.target.value)" />
          </label>
          <label>
            Language (hl)
            <input type="text" placeholder="en" x-bind:value="p.options?.serperHl ?? ''" x-on:input="$store.app.setProviderOption(p, 'serperHl', $event.target.value)" />
          </label>
        </div>
      </template>
      <template x-if="p.type === 'searxng'">
        <label>
          Engines (comma-separated)
          <input type="text" placeholder="Instance defaults" x-bind:value="p.options?.searxngEngines ?? ''" x-on:input="$store.app.setProviderOption(p, 'searxngEngines', $event.target.value)" />
        </label>
      </template>
    </div>
  )
}

function SearchProviders() {
  return (
    <div class="search-providers">
      <p class="wt-help">Order determines fallback priority and breaks ranking ties. With no providers enabled, DuckDuckGo runs by default.</p>
      <template x-for="(p, i) in $store.app.webTools.search.providers" x-bind:key="p.id">
        <div class="search-provider-card">
          <div class="search-provider-row">
            <div class="search-provider-info">
              <span class="search-provider-name" x-text="$store.app.searchProviders[p.type]?.name ?? p.type"></span>
              <span class="search-provider-hint" x-text="$store.app.searchProviders[p.type]?.hint"></span>
            </div>
            <div class="wt-priority">
              <button type="button" class="ghost" title="Move up" x-bind:aria-label="'Move ' + p.type + ' up'" x-bind:disabled="i === 0" x-on:click="$store.app.moveSearchProvider(i, -1)">↑</button>
              <button type="button" class="ghost" title="Move down" x-bind:aria-label="'Move ' + p.type + ' down'" x-bind:disabled="i === $store.app.webTools.search.providers.length - 1" x-on:click="$store.app.moveSearchProvider(i, 1)">↓</button>
            </div>
            <label class="qs-switch">
              <input type="checkbox" x-bind:aria-label="'Enable ' + p.type" x-model="p.enabled" />
              <span class="qs-switch-track"></span>
              <span class="qs-switch-knob"></span>
            </label>
          </div>
          <template x-if="p.enabled && p.type !== 'duckduckgo'">
            <ProviderFields />
          </template>
        </div>
      </template>
    </div>
  )
}

function SearchTest() {
  return (
    <div class="wt-test">
      <label for="wt-query">Test Search</label>
      <div class="wt-test-bar">
        <input id="wt-query" type="text" x-model="$store.app.searchTestQuery" {...{ 'x-on:keydown.enter.prevent': '$store.app.testWebSearch()' }} />
        <button
          type="button"
          x-bind:disabled="$store.app.searchTestPending || !$store.app.searchTestQuery.trim()"
          x-on:click="$store.app.testWebSearch()"
          x-text="$store.app.searchTestPending ? 'Testing…' : 'Test'"
          title="Test every enabled provider without saving"
        >
        </button>
      </div>
      <div class="wt-report" role="status" aria-live="polite">
        <span class="wt-error" x-show="$store.app.searchTestError" x-text="$store.app.searchTestError"></span>
        <template x-for="(d, i) in ($store.app.searchTest?.diagnostics || [])" x-bind:key="i">
          <div class="wt-status" x-bind:class="d.ok ? 'wt-ok' : 'wt-error'">
            <strong x-text="(d.ok ? 'OK · ' : 'Failed · ') + ($store.app.searchProviders[d.provider]?.name ?? d.provider)"></strong>
            <span x-text="d.elapsedMs + ' ms'"></span>
            <span x-text="d.ok ? d.count + ' results' + (d.topDomain ? ' · ' + d.topDomain : '') : d.error"></span>
          </div>
        </template>
        <strong x-show="$store.app.searchTest" x-text="($store.app.searchTest?.total ?? 0) + ' fused results'"></strong>
      </div>
    </div>
  )
}

function TimeAndOutput({ section }: { section: 'search' | 'fetch' }) {
  const path = `$store.app.webTools.${section}`
  return (
    <>
      <label>
        Timeout (s)
        <input
          type="number"
          min="0.001"
          step="0.001"
          required
          x-bind:value={`${path}.timeoutMs / 1000`}
          x-on:change={`${path}.timeoutMs = Math.round($event.target.valueAsNumber * 1000)`}
        />
      </label>
      <label>
        Max Output Chars
        <input type="number" min="1" required {...{ 'x-model.number': `${path}.maxOutputChars` }} />
      </label>
    </>
  )
}

function SearchSettings() {
  return (
    <div x-show="$store.app.webToolsTab === 'search'" {...{ 'x-on:invalid.capture': '$store.app.webToolsTab = "search"' }}>
      <SearchTest />
      <div class="wt-grid">
        <label class="check">
          <input type="checkbox" x-model="$store.app.webTools.search.parallel" />
          Parallel Search
        </label>
        <label class="check" title="Try DuckDuckGo after all configured serial providers">
          <input type="checkbox" x-model="$store.app.webTools.search.fallbackToDdg" x-bind:disabled="$store.app.webTools.search.parallel" />
          Fallback to DDG
        </label>
        <label>
          Max Results
          <select {...{ 'x-model.number': '$store.app.webTools.search.maxResults' }}>
            {[5, 10, 15, 20, 25].map(count => <option value={count} key={count}>{count}</option>)}
          </select>
        </label>
        <label>
          Cache TTL (s)
          <input type="number" min="0" required title="Set to 0 to disable caching" {...{ 'x-model.number': '$store.app.webTools.search.cacheTtlSec' }} />
        </label>
        <TimeAndOutput section="search" />
        <label>
          Max Snippet Chars
          <input type="number" min="1" required {...{ 'x-model.number': '$store.app.webTools.search.maxSnippetChars' }} />
        </label>
      </div>
      <SearchProviders />
    </div>
  )
}

function FetchSettings() {
  return (
    <div x-show="$store.app.webToolsTab === 'fetch'" {...{ 'x-on:invalid.capture': '$store.app.webToolsTab = "fetch"' }}>
      <div class="wt-grid">
        <TimeAndOutput section="fetch" />
      </div>
      {FETCH_PROVIDERS.map(fp => (
        <div class="fetch-provider-card" key={fp.type}>
          <label class="fetch-provider-row">
            <input type="radio" name="fetch-provider" value={fp.type} x-model="$store.app.webTools.fetch.provider" />
            <span class="search-provider-name">{fp.name}</span>
          </label>
          <div class="fetch-provider-hint">{fp.hint}</div>
          {fp.type !== 'builtin' && (
            <template x-if={`$store.app.webTools.fetch.provider === '${fp.type}'`}>
              <div class="wt-fields">
                <input
                  type="password"
                  placeholder={fp.type === 'jina' ? 'API Key (optional)' : 'API Key'}
                  aria-label="Fetch API key"
                  x-bind:value={`$store.app.webTools.fetch.${fp.type}?.apiKey ?? ''`}
                  x-on:input={`$store.app.setFetchKey('${fp.type}', 'apiKey', $event.target.value)`}
                  autocomplete="off"
                />
                {fp.type === 'firecrawl' && (
                  <input
                    type="url"
                    aria-label="Fetch base URL"
                    placeholder="Base URL (optional)"
                    x-bind:value="$store.app.webTools.fetch.firecrawl?.baseUrl ?? ''"
                    x-on:input="$store.app.setFetchKey('firecrawl', 'baseUrl', $event.target.value)"
                  />
                )}
              </div>
            </template>
          )}
        </div>
      ))}
    </div>
  )
}

export function WebToolsDialog() {
  return (
    <Modal showExpr="$store.app.webToolsOpen" title="Web Tools">
      <template x-if="$store.app.webToolsOpen && $store.app.webTools">
        <form
          class="wt-form"
          {...{ 'x-on:submit.prevent': '$store.app.saveWebTools()' }}
          x-on:input="$store.app.resetSearchTest()"
        >
          <div class="wt-tabs">
            {['Search', 'Fetch'].map(tab => (
              <button
                key={tab}
                type="button"
                class="wt-tab"
                x-bind:class={`{ active: $store.app.webToolsTab === '${tab.toLowerCase()}' }`}
                x-on:click={`$store.app.webToolsTab = '${tab.toLowerCase()}'`}
              >
                {tab}
              </button>
            ))}
          </div>
          <div class="wt-scroll">
            <label class="wt-proxy">
              Proxy URL · shared by Search and Fetch
              <input type="url" placeholder="http://127.0.0.1:7890" x-model="$store.app.webTools.proxyUrl" autocomplete="off" />
            </label>
            <SearchSettings />
            <FetchSettings />
          </div>
          <div class="search-dialog-actions">
            <button type="submit" x-bind:disabled="$store.app.webToolsSaving">Save</button>
            <button type="button" class="ghost" x-on:click="$store.app.webToolsOpen = false">Cancel</button>
          </div>
        </form>
      </template>
    </Modal>
  )
}
