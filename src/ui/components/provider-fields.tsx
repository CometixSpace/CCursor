import { CustomSelect } from './custom-select'
import { IconChevron, IconClose, IconEye, IconEyeOff, IconPlus } from './icons'

const PROVIDER_TYPES = [
  { value: 'anthropic', label: 'Anthropic' },
  { value: 'openai-chat', label: 'OpenAI Chat' },
  { value: 'openai-responses', label: 'OpenAI Responses' },
  { value: 'gemini', label: 'Gemini' },
]

const AUTH_KINDS = [
  { value: 'apiKey', label: 'API Key' },
  { value: 'token', label: 'Bearer Token' },
]

/** Provider 表单字段 — 高频字段直出，Proxy 与 Headers 收纳进带摘要徽章的高级连接区 */
export function ProviderFields() {
  return (
    <div class="provider-fields">
      <div class="field">
        <label class="field-label">
          <span>Name</span>
          <span class="req-mark">*</span>
        </label>
        <input
          type="text"
          x-bind:data-field-key="'p:' + p.id + ':name'"
          x-effect="if(document.activeElement !== $el) $el.value = $store.app.getDraft(p.id).name || ''"
          x-on:input="$store.app.updateField(p.id, 'name', $event.target.value)"
          x-on:blur="$store.app.touch(p.id, 'name')"
          placeholder="My Anthropic"
          x-bind:class="{ 'invalid': !!$store.app.fieldError(p.id, 'name') }"
        />
        <div class="err" x-show="!!$store.app.fieldError(p.id, 'name')" x-text="$store.app.fieldError(p.id, 'name')"></div>
      </div>

      {/* Type (+ Anthropic 时的 Auth Kind) — 窄栏下自动单列折行 */}
      <div
        class="field-row"
        x-bind:class="{ 'single-col': $store.app.getDraft(p.id).type !== 'anthropic' }"
      >
        <div class="field">
          <label class="field-label">Provider Type</label>
          <CustomSelect
            valueExpr="$store.app.getDraft(p.id).type"
            changeExpr="$store.app.changeProviderType(p.id, $value)"
            options={PROVIDER_TYPES}
          />
        </div>
        <div class="field" x-show="$store.app.getDraft(p.id).type === 'anthropic'" x-cloak>
          <label class="field-label">Auth Kind</label>
          <CustomSelect
            valueExpr="$store.app.getDraft(p.id).auth?.kind || 'apiKey'"
            changeExpr="$store.app.updateField(p.id, 'auth.kind', $value)"
            options={AUTH_KINDS}
          />
        </div>
      </div>

      <div class="field">
        <label class="field-label">
          <span>Base URL</span>
          <span class="label-hint">optional</span>
        </label>
        <input
          type="text"
          x-bind:data-field-key="'p:' + p.id + ':baseUrl'"
          x-effect="if(document.activeElement !== $el) $el.value = $store.app.getDraft(p.id).baseUrl || ''"
          x-on:input="$store.app.updateField(p.id, 'baseUrl', $event.target.value)"
          x-on:blur="$store.app.touch(p.id, 'baseUrl')"
          x-bind:placeholder="$store.app.providerMeta($store.app.getDraft(p.id).type).defaultBaseUrl + ' (default)'"
          x-bind:class="{ 'invalid': !!$store.app.fieldError(p.id, 'baseUrl') }"
        />
        <div class="err" x-show="!!$store.app.fieldError(p.id, 'baseUrl')" x-text="$store.app.fieldError(p.id, 'baseUrl')"></div>
      </div>

      <div class="field" x-data="{ showKey: false }">
        <label class="field-label">
          <span x-text="$store.app.getDraft(p.id).type === 'anthropic' && $store.app.getDraft(p.id).auth?.kind === 'token' ? 'Bearer Token' : 'API Key'"></span>
          <span class="req-mark">*</span>
        </label>
        <div class="input-reveal">
          <input
            x-bind:type="showKey ? 'text' : 'password'"
            x-bind:data-field-key="'p:' + p.id + ':authValue'"
            x-effect="if(document.activeElement !== $el) $el.value = $store.app.getDraft(p.id).auth?.value || ''"
            x-on:input="$store.app.updateField(p.id, 'auth.value', $event.target.value)"
            x-on:blur="$store.app.touch(p.id, 'authValue')"
            x-bind:placeholder="$store.app.providerMeta($store.app.getDraft(p.id).type).authPlaceholder"
            x-bind:class="{ 'invalid': !!$store.app.fieldError(p.id, 'authValue') }"
            autocomplete="off"
          />
          <button
            type="button"
            class="reveal-btn"
            x-on:click="showKey = !showKey"
            x-bind:title="showKey ? 'Hide key' : 'Show key'"
          >
            <span x-show="!showKey"><IconEye size={13} /></span>
            <span x-show="showKey" x-cloak><IconEyeOff size={13} /></span>
          </button>
        </div>
        <div class="err" x-show="!!$store.app.fieldError(p.id, 'authValue')" x-text="$store.app.fieldError(p.id, 'authValue')"></div>
      </div>

      {/* ── 高级连接设置 (Proxy + Custom Headers) ── */}
      <div class="disclosure">
        <button
          type="button"
          class="disclosure-head"
          x-on:click="$store.app.toggleAdvanced(p.id)"
        >
          <span class="disclosure-caret" x-bind:class="{ 'open': $store.app.advancedOpen[p.id] }">
            <IconChevron size={11} />
          </span>
          <span class="disclosure-title">Advanced</span>
          <span
            class="disclosure-badge"
            x-show="$store.app.advancedSummary(p.id)"
            x-text="$store.app.advancedSummary(p.id)"
          >
          </span>
          <span
            class="err-dot"
            title="Validation error inside Advanced"
            x-show="!!$store.app.fieldError(p.id, 'proxyUrl') || !!$store.app.fieldError(p.id, 'headers')"
          >
          </span>
        </button>

        <div class="disclosure-body" x-show="$store.app.advancedOpen[p.id]" x-cloak>
          <div class="field" x-show="$store.app.getDraft(p.id).type !== 'gemini'">
            <label class="field-label">
              <span>HTTP Proxy URL</span>
              <span class="label-hint">optional</span>
            </label>
            <input
              type="text"
              x-bind:data-field-key="'p:' + p.id + ':proxyUrl'"
              x-effect="if(document.activeElement !== $el) $el.value = $store.app.getDraft(p.id).proxyUrl || ''"
              x-on:input="$store.app.updateField(p.id, 'proxyUrl', $event.target.value)"
              x-on:blur="$store.app.touch(p.id, 'proxyUrl')"
              placeholder="http://127.0.0.1:7890"
              x-bind:class="{ 'invalid': !!$store.app.fieldError(p.id, 'proxyUrl') }"
            />
            <div class="err" x-show="!!$store.app.fieldError(p.id, 'proxyUrl')" x-text="$store.app.fieldError(p.id, 'proxyUrl')"></div>
          </div>

          {/* Custom Headers — KV 行内编辑 + Raw JSON 双模式 */}
          <div class="field">
            <div class="field-label-bar">
              <label class="field-label">Custom Headers</label>
              <div class="seg-tabs">
                <button
                  type="button"
                  class="seg-tab"
                  x-bind:class="{ 'active': $store.app.getHeadersMode(p.id) === 'kv' }"
                  x-on:click="$store.app.switchHeadersMode(p.id, 'kv')"
                >
                  KV
                </button>
                <button
                  type="button"
                  class="seg-tab"
                  x-bind:class="{ 'active': $store.app.getHeadersMode(p.id) === 'json' }"
                  x-on:click="$store.app.switchHeadersMode(p.id, 'json')"
                >
                  JSON
                </button>
              </div>
            </div>

            {/* KV 模式 */}
            <div class="kv-editor" x-show="$store.app.getHeadersMode(p.id) === 'kv'">
              <template x-for="row in $store.app.getHeaderRows(p.id)" x-bind:key="row.id">
                <div class="kv-row">
                  <input
                    type="text"
                    class="kv-key"
                    placeholder="Header-Name"
                    x-effect="if(document.activeElement !== $el) $el.value = row.key || ''"
                    x-on:input="$store.app.updateHeaderRow(p.id, row.id, 'key', $event.target.value)"
                  />
                  <input
                    type="text"
                    class="kv-val"
                    placeholder="Value"
                    x-effect="if(document.activeElement !== $el) $el.value = row.value || ''"
                    x-on:input="$store.app.updateHeaderRow(p.id, row.id, 'value', $event.target.value)"
                  />
                  <button
                    type="button"
                    class="icon-btn xs kv-del"
                    title="Remove header"
                    x-on:click="$store.app.removeHeaderRow(p.id, row.id)"
                  >
                    <IconClose size={11} />
                  </button>
                </div>
              </template>
              <div class="kv-footer">
                <button
                  type="button"
                  class="chip-btn"
                  x-on:click="$store.app.addHeaderRow(p.id)"
                >
                  <IconPlus size={10} />
                  <span>Header</span>
                </button>
                <template x-for="preset in $store.app.headerPresets($store.app.getDraft(p.id).type)" x-bind:key="preset.label">
                  <button
                    type="button"
                    class="chip-btn subtle"
                    x-bind:title="'Add ' + preset.key + ': ' + preset.value"
                    x-on:click="$store.app.addHeaderRow(p.id, preset.key, preset.value)"
                    x-text="'+ ' + preset.label"
                  >
                  </button>
                </template>
              </div>
            </div>

            {/* Raw JSON 模式 */}
            <div x-show="$store.app.getHeadersMode(p.id) === 'json'" x-cloak>
              <textarea
                rows={3}
                class="mono-input"
                x-bind:data-field-key="'p:' + p.id + ':headers'"
                x-effect="if(document.activeElement !== $el) $el.value = $store.app.formatHeadersJson(p.id)"
                x-on:input="$store.app.updateHeadersJson(p.id, $event.target.value)"
                x-on:blur="$store.app.touch(p.id, 'headers')"
                x-bind:class="{ 'invalid': !!$store.app.headersInvalid[p.id] }"
                placeholder={'{"anthropic-beta": "interleaved-thinking-2025-05-14"}'}
              >
              </textarea>
              <div class="err" x-show="!!$store.app.headersInvalid[p.id]">Invalid JSON object</div>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
