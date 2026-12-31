import { Autocomplete } from './autocomplete'
import { CustomSelect } from './custom-select'
import { IconArrowDown, IconArrowUp, IconChevron, IconCopy } from './icons'

const THINKING_LEVELS_ANTHROPIC = [
  { value: 'low', label: 'low' },
  { value: 'medium', label: 'medium' },
  { value: 'high', label: 'high' },
  { value: 'xhigh', label: 'xhigh' },
  { value: 'max', label: 'max' },
]
const THINKING_LEVELS_OPENAI = [
  { value: 'minimal', label: 'minimal' },
  { value: 'low', label: 'low' },
  { value: 'medium', label: 'medium' },
  { value: 'high', label: 'high' },
  { value: 'xhigh', label: 'xhigh' },
  { value: 'max', label: 'max' },
]
const THINKING_LEVELS_GEMINI = [
  { value: 'minimal', label: 'minimal' },
  { value: 'low', label: 'low' },
  { value: 'medium', label: 'medium' },
  { value: 'high', label: 'high' },
]

const QS_LEVELS_ANTHROPIC = THINKING_LEVELS_ANTHROPIC.map(l => l.value)
const QS_LEVELS_OPENAI = THINKING_LEVELS_OPENAI.map(l => l.value)
const QS_LEVELS_GEMINI = THINKING_LEVELS_GEMINI.map(l => l.value)

const CONTEXT_PRESETS = [
  { label: '128K', value: 128_000 },
  { label: '200K', value: 200_000 },
  { label: '1M', value: 1_000_000 },
]

const OUTPUT_PRESETS = [
  { label: '8K', value: 8_192 },
  { label: '16K', value: 16_384 },
  { label: '64K', value: 64_000 },
]

/**
 * 单个 Model 卡片 — 在 x-for="(m, mIdx) in ..." 作用域内使用
 *
 * 全部 provider type 判定统一读取 $store.app.getDraft(p.id).type，
 * 确保未保存切换 Provider Type 时 Thinking / QuickSwitch 子控件实时联动。
 */
export function ModelCard() {
  return (
    <div
      class="model-item"
      x-bind:class="{ 'is-disabled': m.defaultOn !== true, 'has-error': $store.app.modelHasVisibleError(p.id, m._rowKey || m.id), 'open': $store.app.modelExpanded[p.id]?.[m._rowKey || m.id] }"
    >
      <div class="model-head" x-on:click="$store.app.toggleModelExpand(p.id, m._rowKey || m.id)">
        <span class="disclosure-caret" x-bind:class="{ 'open': $store.app.modelExpanded[p.id]?.[m._rowKey || m.id] }">
          <IconChevron size={11} />
        </span>
        <span class="model-title" x-text="m.displayName || m.apiModel || '(unnamed model)'"></span>
        <span class="model-hover-actions" {...{ 'x-on:click.stop': '' }}>
          <button
            type="button"
            class="icon-btn xs"
            title="Duplicate model"
            x-on:click="$store.app.duplicateModel(p.id, m._rowKey || m.id)"
          >
            <IconCopy size={11} />
          </button>
          <button
            type="button"
            class="icon-btn xs"
            title="Move up"
            x-show="mIdx > 0"
            x-on:click="$store.app.moveModel(p.id, m._rowKey || m.id, -1)"
          >
            <IconArrowUp size={11} />
          </button>
          <button
            type="button"
            class="icon-btn xs"
            title="Move down"
            x-show="mIdx < ($store.app.getDraft(p.id).models || []).length - 1"
            x-on:click="$store.app.moveModel(p.id, m._rowKey || m.id, 1)"
          >
            <IconArrowDown size={11} />
          </button>
        </span>
        <span
          class="err-dot"
          title="Model has validation errors"
          x-show="$store.app.modelHasVisibleError(p.id, m._rowKey || m.id)"
        >
        </span>
        <span
          class="model-ctx-pill"
          x-show="$store.app.fmtCtx(m.contextTokenLimit)"
          x-text="$store.app.fmtCtx(m.contextTokenLimit)"
        >
        </span>
        <label
          class="model-switch"
          title="Show model in Cursor picker"
          {...{ 'x-on:click.stop': '' }}
        >
          <input
            type="checkbox"
            x-bind:checked="m.defaultOn === true"
            x-on:change="$store.app.updateModelField(p.id, m._rowKey || m.id, 'defaultOn', $event.target.checked)"
          />
          <span class="model-switch-track"></span>
          <span class="model-switch-knob"></span>
        </label>
      </div>

      <div class="model-body" x-show="$store.app.modelExpanded[p.id]?.[m._rowKey || m.id]" x-cloak>
        {/* API Model + Catalog Autocomplete */}
        <div class="field autocomplete" {...{ 'x-on:click.outside': '$store.app.acClose()' }}>
          <label class="field-label">
            <span>API Model</span>
            <span class="req-mark">*</span>
            <span class="label-hint">catalog search</span>
          </label>
          <div class="ac-input-wrap">
            <input
              type="text"
              class="mono-input"
              x-ref="acInput"
              x-bind:data-field-key="'m:' + p.id + ':' + (m._rowKey || m.id) + ':apiModel'"
              x-effect="if(document.activeElement !== $el) $el.value = m.apiModel || ''"
              x-on:input="$store.app.updateModelField(p.id, m._rowKey || m.id, 'apiModel', $event.target.value); $store.app.searchCatalog(p.id, m._rowKey || m.id, $event.target.value)"
              x-on:blur="$store.app.touch(p.id, 'm:' + (m._rowKey || m.id) + ':apiModel')"
              {...{ 'x-on:keydown.arrow-down.prevent': '$store.app.acNavigate(1)' }}
              {...{ 'x-on:keydown.arrow-up.prevent': '$store.app.acNavigate(-1)' }}
              {...{ 'x-on:keydown.enter.prevent': '$store.app.acSelect(p.id, m._rowKey || m.id)' }}
              {...{ 'x-on:keydown.escape.prevent': '$store.app.acClose()' }}
              placeholder="e.g. claude-sonnet-4-5"
              autocomplete="off"
              x-bind:class="{ 'invalid': !!$store.app.modelError(p.id, m._rowKey || m.id, 'apiModel') }"
            />
            <button
              class="ac-toggle"
              type="button"
              title="Browse model catalog"
              tabindex={-1}
              {...{ 'x-on:mousedown.prevent': '$store.app.toggleCatalog(p.id, m._rowKey || m.id, $refs.acInput)' }}
            >
              <span class="ac-toggle-caret" x-bind:class="{ 'open': $store.app.ac?.pid === p.id && $store.app.ac?.mid === (m._rowKey || m.id) }">
                <IconChevron size={11} />
              </span>
            </button>
          </div>
          <div class="err" x-show="!!$store.app.modelError(p.id, m._rowKey || m.id, 'apiModel')" x-text="$store.app.modelError(p.id, m._rowKey || m.id, 'apiModel')"></div>
          <Autocomplete />
        </div>

        {/* Display Name */}
        <div class="field">
          <label class="field-label">
            <span>Display Name</span>
            <span class="req-mark">*</span>
          </label>
          <input
            type="text"
            x-bind:data-field-key="'m:' + p.id + ':' + (m._rowKey || m.id) + ':displayName'"
            x-effect="if(document.activeElement !== $el) $el.value = m.displayName || ''"
            x-on:input="$store.app.updateModelField(p.id, m._rowKey || m.id, 'displayName', $event.target.value)"
            x-on:blur="$store.app.touch(p.id, 'm:' + (m._rowKey || m.id) + ':displayName')"
            placeholder="Shown in Cursor model picker"
            x-bind:class="{ 'invalid': !!$store.app.modelError(p.id, m._rowKey || m.id, 'displayName') }"
          />
          <div class="err" x-show="!!$store.app.modelError(p.id, m._rowKey || m.id, 'displayName')" x-text="$store.app.modelError(p.id, m._rowKey || m.id, 'displayName')"></div>
        </div>

        {/* Capabilities Pill Toggles — 窄栏自由折行，触感清晰 */}
        <div class="field">
          <label class="field-label">Capabilities</label>
          <div class="cap-pills">
            <label class="cap-pill" title="Enable Agent / tool calling">
              <input type="checkbox" x-bind:checked="m.supportsAgent !== false" x-on:change="$store.app.updateModelField(p.id, m._rowKey || m.id, 'supportsAgent', $event.target.checked)" />
              <span>Agent</span>
            </label>
            <label class="cap-pill" title="Enable image attachment support">
              <input type="checkbox" x-bind:checked="m.supportsImages !== false" x-on:change="$store.app.updateModelField(p.id, m._rowKey || m.id, 'supportsImages', $event.target.checked)" />
              <span>Images</span>
            </label>
            <label class="cap-pill" title="Enable Cmd+K inline edit">
              <input type="checkbox" x-bind:checked="m.supportsCmdK !== false" x-on:change="$store.app.updateModelField(p.id, m._rowKey || m.id, 'supportsCmdK', $event.target.checked)" />
              <span>Cmd+K</span>
            </label>
            <label class="cap-pill" title="Fast mode (OpenAI priority tier / Anthropic fast-mode beta)">
              <input type="checkbox" x-bind:checked="m.fastMode === true" x-on:change="$store.app.updateModelField(p.id, m._rowKey || m.id, 'fastMode', $event.target.checked || undefined)" />
              <span>Fast</span>
            </label>
            <label class="cap-pill accent" title="Enable extended reasoning / thinking">
              <input type="checkbox" x-bind:checked="m.thinking === true" x-on:change="$store.app.updateModelField(p.id, m._rowKey || m.id, 'thinking', $event.target.checked)" />
              <span>Thinking</span>
            </label>
          </div>
        </div>

        {/* Dedicated Thinking Config Row — 独立成行，不再挤在 3 列网格里 */}
        <div class="thinking-panel" x-show="m.thinking === true" x-cloak>
          {/* Anthropic: Level ↔ Budget */}
          <template x-if="$store.app.getDraft(p.id).type === 'anthropic'">
            <div class="thinking-panel-inner">
              <div class="thinking-row">
                <div class="seg-tabs">
                  <button
                    type="button"
                    class="seg-tab"
                    x-bind:class="{ 'active': !!m.thinkingLevel }"
                    x-on:click="$store.app.setThinkingMode(p.id, m._rowKey || m.id, 'level')"
                    title="Adaptive effort level (Claude 4.5+)"
                  >
                    Level
                  </button>
                  <button
                    type="button"
                    class="seg-tab"
                    x-bind:class="{ 'active': !m.thinkingLevel }"
                    x-on:click="$store.app.setThinkingMode(p.id, m._rowKey || m.id, 'budget')"
                    title="Fixed thinking budget_tokens (Claude 4.x)"
                  >
                    Budget
                  </button>
                </div>
                <div class="thinking-control" x-show="!!m.thinkingLevel">
                  <CustomSelect
                    compact
                    valueExpr="m.thinkingLevel || 'high'"
                    changeExpr="$store.app.updateModelField(p.id, m._rowKey || m.id, 'thinkingLevel', $value || undefined)"
                    options={THINKING_LEVELS_ANTHROPIC}
                    title="Anthropic effort level"
                  />
                </div>
                <div class="thinking-control" x-show="!m.thinkingLevel">
                  <div class="token-input-wrap">
                    <input
                      type="text"
                      inputmode="text"
                      class="mono-input"
                      x-bind:data-field-key="'m:' + p.id + ':' + (m._rowKey || m.id) + ':thinkingBudgetTokens'"
                      x-effect="if(document.activeElement !== $el) $el.value = m.thinkingBudgetTokens ?? ''"
                      x-on:input="$store.app.updateModelToken(p.id, m._rowKey || m.id, 'thinkingBudgetTokens', $event.target.value)"
                      x-on:blur="$store.app.normalizeTokenInputEl(p.id, m._rowKey || m.id, 'thinkingBudgetTokens', $el)"
                      {...{ 'x-on:keydown.enter.prevent': '$store.app.normalizeTokenInputEl(p.id, m._rowKey || m.id, \'thinkingBudgetTokens\', $el)' }}
                      placeholder="≥ 1024 (e.g. 10k)"
                      x-bind:class="{ 'invalid': !!$store.app.modelError(p.id, m._rowKey || m.id, 'thinkingBudgetTokens') }"
                    />
                    <span
                      class="token-badge"
                      x-show="$store.app.fmtCtx(m.thinkingBudgetTokens)"
                      x-text="$store.app.fmtCtx(m.thinkingBudgetTokens)"
                    >
                    </span>
                  </div>
                </div>
              </div>
              <div class="err" x-show="!!$store.app.modelError(p.id, m._rowKey || m.id, 'thinkingBudgetTokens')" x-text="$store.app.modelError(p.id, m._rowKey || m.id, 'thinkingBudgetTokens')"></div>
            </div>
          </template>

          {/* OpenAI: Reasoning Effort */}
          <template x-if="$store.app.getDraft(p.id).type === 'openai-chat' || $store.app.getDraft(p.id).type === 'openai-responses'">
            <div class="thinking-row">
              <span class="thinking-inline-label">Effort</span>
              <div class="thinking-control">
                <CustomSelect
                  compact
                  valueExpr="m.thinkingLevel || 'medium'"
                  changeExpr="$store.app.updateModelField(p.id, m._rowKey || m.id, 'thinkingLevel', $value)"
                  options={THINKING_LEVELS_OPENAI}
                  title="OpenAI reasoning_effort"
                />
              </div>
            </div>
          </template>

          {/* Gemini: Level ↔ Budget (-1 auto / 0 off / tokens) */}
          <template x-if="$store.app.getDraft(p.id).type === 'gemini'">
            <div class="thinking-panel-inner">
              <div class="thinking-row">
                <div class="seg-tabs">
                  <button
                    type="button"
                    class="seg-tab"
                    x-bind:class="{ 'active': !!m.thinkingLevel }"
                    x-on:click="$store.app.setThinkingMode(p.id, m._rowKey || m.id, 'level')"
                    title="Gemini thinkingLevel (2.5+)"
                  >
                    Level
                  </button>
                  <button
                    type="button"
                    class="seg-tab"
                    x-bind:class="{ 'active': !m.thinkingLevel }"
                    x-on:click="$store.app.setThinkingMode(p.id, m._rowKey || m.id, 'budget')"
                    title="Gemini thinkingBudget (-1 auto, 0 off, or tokens)"
                  >
                    Budget
                  </button>
                </div>
                <div class="thinking-control" x-show="!!m.thinkingLevel">
                  <CustomSelect
                    compact
                    valueExpr="m.thinkingLevel || 'medium'"
                    changeExpr="$store.app.updateModelField(p.id, m._rowKey || m.id, 'thinkingLevel', $value || undefined)"
                    options={THINKING_LEVELS_GEMINI}
                    title="Gemini thinkingLevel"
                  />
                </div>
                <div class="thinking-control" x-show="!m.thinkingLevel">
                  <div class="token-input-wrap">
                    <input
                      type="text"
                      inputmode="text"
                      class="mono-input"
                      x-bind:data-field-key="'m:' + p.id + ':' + (m._rowKey || m.id) + ':thinkingBudgetTokens'"
                      x-effect="if(document.activeElement !== $el) $el.value = m.thinkingBudgetTokens ?? ''"
                      x-on:input="$store.app.updateModelToken(p.id, m._rowKey || m.id, 'thinkingBudgetTokens', $event.target.value)"
                      x-on:blur="$store.app.normalizeTokenInputEl(p.id, m._rowKey || m.id, 'thinkingBudgetTokens', $el)"
                      {...{ 'x-on:keydown.enter.prevent': '$store.app.normalizeTokenInputEl(p.id, m._rowKey || m.id, \'thinkingBudgetTokens\', $el)' }}
                      placeholder="-1 auto / 0 off / 8k"
                      x-bind:class="{ 'invalid': !!$store.app.modelError(p.id, m._rowKey || m.id, 'thinkingBudgetTokens') }"
                    />
                    <span
                      class="token-badge"
                      x-show="Number(m.thinkingBudgetTokens) === -1 || Number(m.thinkingBudgetTokens) === 0 || !!$store.app.fmtCtx(m.thinkingBudgetTokens)"
                      x-text="Number(m.thinkingBudgetTokens) === -1 ? 'Auto' : (Number(m.thinkingBudgetTokens) === 0 ? 'Off' : $store.app.fmtCtx(m.thinkingBudgetTokens))"
                    >
                    </span>
                  </div>
                </div>
              </div>
              <div class="err" x-show="!!$store.app.modelError(p.id, m._rowKey || m.id, 'thinkingBudgetTokens')" x-text="$store.app.modelError(p.id, m._rowKey || m.id, 'thinkingBudgetTokens')"></div>
            </div>
          </template>
        </div>

        {/* Context & Max Output Token Limits (支持 200k / 1m 简写 + 快捷芯片) */}
        <div class="field-row">
          <div class="field">
            <label class="field-label">
              <span>Context Limit</span>
              <span class="req-mark">*</span>
            </label>
            <div class="token-input-wrap">
              <input
                type="text"
                inputmode="text"
                class="mono-input"
                x-bind:data-field-key="'m:' + p.id + ':' + (m._rowKey || m.id) + ':contextTokenLimit'"
                x-effect="if(document.activeElement !== $el) $el.value = m.contextTokenLimit ?? ''"
                x-on:input="$store.app.updateModelToken(p.id, m._rowKey || m.id, 'contextTokenLimit', $event.target.value)"
                x-on:blur="$store.app.normalizeTokenInputEl(p.id, m._rowKey || m.id, 'contextTokenLimit', $el)"
                {...{ 'x-on:keydown.enter.prevent': '$store.app.normalizeTokenInputEl(p.id, m._rowKey || m.id, \'contextTokenLimit\', $el)' }}
                placeholder="e.g. 200k"
                x-bind:class="{ 'invalid': !!$store.app.modelError(p.id, m._rowKey || m.id, 'contextTokenLimit') }"
              />
              <span
                class="token-badge"
                x-show="$store.app.fmtCtx(m.contextTokenLimit)"
                x-text="$store.app.fmtCtx(m.contextTokenLimit)"
              >
              </span>
            </div>
            <div class="preset-chips">
              {CONTEXT_PRESETS.map(pr => (
                <button
                  type="button"
                  key={pr.label}
                  class="preset-chip"
                  x-bind:class={`{ 'active': Number(m.contextTokenLimit) === ${pr.value} }`}
                  x-on:click={`$store.app.applyTokenPreset(p.id, m._rowKey || m.id, 'contextTokenLimit', ${pr.value})`}
                >
                  {pr.label}
                </button>
              ))}
            </div>
            <div class="err" x-show="!!$store.app.modelError(p.id, m._rowKey || m.id, 'contextTokenLimit')" x-text="$store.app.modelError(p.id, m._rowKey || m.id, 'contextTokenLimit')"></div>
          </div>

          <div class="field">
            <div class="field-label-bar">
              <label class="field-label">
                <span>Max Output</span>
                <span class="req-mark" x-show="m.noMaxTokens !== true">*</span>
              </label>
              <label class="omit-toggle" title="Omit max_output_tokens from API request (for gateways that reject it)">
                <input
                  type="checkbox"
                  x-bind:checked="m.noMaxTokens === true"
                  x-on:change="$store.app.updateModelField(p.id, m._rowKey || m.id, 'noMaxTokens', $event.target.checked)"
                />
                <span>Omit</span>
              </label>
            </div>
            <div class="token-input-wrap">
              <input
                type="text"
                inputmode="text"
                class="mono-input"
                x-bind:data-field-key="'m:' + p.id + ':' + (m._rowKey || m.id) + ':maxOutputTokens'"
                x-effect="if(document.activeElement !== $el) $el.value = m.maxOutputTokens ?? ''"
                x-on:input="$store.app.updateModelToken(p.id, m._rowKey || m.id, 'maxOutputTokens', $event.target.value)"
                x-on:blur="$store.app.normalizeTokenInputEl(p.id, m._rowKey || m.id, 'maxOutputTokens', $el)"
                {...{ 'x-on:keydown.enter.prevent': '$store.app.normalizeTokenInputEl(p.id, m._rowKey || m.id, \'maxOutputTokens\', $el)' }}
                x-bind:placeholder="m.noMaxTokens === true ? 'omitted' : 'e.g. 16k'"
                x-bind:disabled="m.noMaxTokens === true"
                x-bind:class="{ 'invalid': !!$store.app.modelError(p.id, m._rowKey || m.id, 'maxOutputTokens') }"
              />
              <span
                class="token-badge"
                x-show="m.noMaxTokens !== true && !!$store.app.fmtCtx(m.maxOutputTokens)"
                x-text="$store.app.fmtCtx(m.maxOutputTokens)"
              >
              </span>
            </div>
            <div class="preset-chips" x-show="m.noMaxTokens !== true">
              {OUTPUT_PRESETS.map(pr => (
                <button
                  type="button"
                  key={pr.label}
                  class="preset-chip"
                  x-bind:class={`{ 'active': Number(m.maxOutputTokens) === ${pr.value} }`}
                  x-on:click={`$store.app.applyTokenPreset(p.id, m._rowKey || m.id, 'maxOutputTokens', ${pr.value})`}
                >
                  {pr.label}
                </button>
              ))}
            </div>
            <div class="err" x-show="!!$store.app.modelError(p.id, m._rowKey || m.id, 'maxOutputTokens')" x-text="$store.app.modelError(p.id, m._rowKey || m.id, 'maxOutputTokens')"></div>
          </div>
        </div>

        {/* 低频项折叠: Model ID + Tooltip Markdown + QuickSwitch Options */}
        <div class="disclosure subtle">
          <button
            type="button"
            class="disclosure-head"
            x-on:click="$store.app.toggleModelMore(p.id, m._rowKey || m.id)"
          >
            <span class="disclosure-caret" x-bind:class="{ 'open': $store.app.modelMoreOpen[p.id]?.[m._rowKey || m.id] }">
              <IconChevron size={11} />
            </span>
            <span class="disclosure-title">Model ID & QuickSwitch</span>
            <span
              class="disclosure-badge"
              x-show="$store.app.modelMoreSummary(m)"
              x-text="$store.app.modelMoreSummary(m)"
            >
            </span>
          </button>

          <div class="disclosure-body" x-show="$store.app.modelMoreOpen[p.id]?.[m._rowKey || m.id]" x-cloak>
            {/* Model ID (routing & Cursor picker key) + legacy normalize + aliases */}
            <div class="field">
              <div class="field-label-bar">
                <label class="field-label">
                  <span>Model ID</span>
                  <span class="label-hint">routing & picker key</span>
                </label>
                <button
                  type="button"
                  class="btn-xs ghost"
                  x-show="$store.app.isLegacyModelId(m.id)"
                  x-on:click="$store.app.normalizeModelId(p.id, m._rowKey || m.id)"
                  title="Derive a semantic ID from API Model and keep the old ID as an alias"
                >
                  Normalize
                </button>
              </div>
              <input
                type="text"
                class="mono-input"
                x-bind:data-field-key="'m:' + p.id + ':' + (m._rowKey || m.id) + ':id'"
                x-effect="if(document.activeElement !== $el) $el.value = m.id || ''"
                x-on:input="$store.app.updateModelId(p.id, m._rowKey || m.id, $event.target.value)"
                x-on:blur="$store.app.touch(p.id, 'm:' + (m._rowKey || m.id) + ':id')"
                placeholder="Auto-derived from API Model"
                autocomplete="off"
                x-bind:class="{ 'invalid': !!$store.app.modelError(p.id, m._rowKey || m.id, 'id') }"
              />
              <div class="err" x-show="!!$store.app.modelError(p.id, m._rowKey || m.id, 'id')" x-text="$store.app.modelError(p.id, m._rowKey || m.id, 'id')"></div>
              <div class="alias-row" x-show="Array.isArray(m.aliases) && m.aliases.length > 0">
                <span class="alias-label">Aliases</span>
                <template x-for="al in (m.aliases || [])" x-bind:key="al">
                  <span class="alias-chip">
                    <span x-text="al"></span>
                    <button
                      type="button"
                      class="qs-tag-x"
                      title="Remove alias"
                      x-on:click="$store.app.removeModelAlias(p.id, m._rowKey || m.id, al)"
                    >
                      &times;
                    </button>
                  </span>
                </template>
              </div>
            </div>

            <div class="field">
              <label class="field-label">
                <span>Tooltip Markdown</span>
                <span class="label-hint">hover in picker</span>
              </label>
              <textarea
                rows={2}
                x-effect="if(document.activeElement !== $el) $el.value = m.tooltipMarkdown || ''"
                x-on:input="$store.app.updateModelField(p.id, m._rowKey || m.id, 'tooltipMarkdown', $event.target.value)"
                placeholder="**Model name**<br/>Short description"
              >
              </textarea>
            </div>

            {/* QuickSwitch Options — 无冗余多层嵌套 */}
            <div class="qs-list">
              <div class="qs-list-title" title="Checked options appear in Cursor's model picker Edit panel for runtime switching.">
                QuickSwitch (Picker Edit Panel)
              </div>

              {/* Anthropic: Thinking Toggle + Effort Levels */}
              <template x-if="$store.app.getDraft(p.id).type === 'anthropic'">
                <div class="qs-item">
                  <div class="qs-row">
                    <span class="qs-label">Thinking Toggle</span>
                    <label class="qs-switch">
                      <input type="checkbox" x-bind:checked="m.parameters?.thinking === true" x-on:change="$store.app.setEditParam(p.id, m._rowKey || m.id, 'thinking', $event.target.checked || undefined)" />
                      <span class="qs-switch-track"></span>
                      <span class="qs-switch-knob"></span>
                    </label>
                  </div>
                </div>
              </template>
              <template x-if="$store.app.getDraft(p.id).type === 'anthropic'">
                <div class="qs-item">
                  <div class="qs-row">
                    <span class="qs-label">Effort Levels</span>
                    <label class="qs-switch">
                      <input type="checkbox" x-bind:checked="Array.isArray(m.parameters?.effort)" x-on:change={`$store.app.setEditParam(p.id, m._rowKey || m.id, 'effort', $event.target.checked ? ${JSON.stringify(QS_LEVELS_ANTHROPIC)} : undefined)`} />
                      <span class="qs-switch-track"></span>
                      <span class="qs-switch-knob"></span>
                    </label>
                  </div>
                  <template x-if="Array.isArray(m.parameters?.effort)">
                    <div class="qs-item-body">
                      <div class="qs-chips">
                        {QS_LEVELS_ANTHROPIC.map(lv => (
                          <label class="qs-chip" key={lv}>
                            <input type="checkbox" x-bind:checked={`!!m.parameters?.effort?.includes('${lv}')`} x-on:change={`$store.app.toggleEditParamArrayItem(p.id, m._rowKey || m.id, 'effort', '${lv}', $event.target.checked)`} />
                            <span>{lv}</span>
                          </label>
                        ))}
                      </div>
                    </div>
                  </template>
                </div>
              </template>

              {/* Gemini: Thinking Toggle + Effort Levels */}
              <template x-if="$store.app.getDraft(p.id).type === 'gemini'">
                <div class="qs-item">
                  <div class="qs-row">
                    <span class="qs-label">Thinking Toggle</span>
                    <label class="qs-switch">
                      <input type="checkbox" x-bind:checked="m.parameters?.thinking === true" x-on:change="$store.app.setEditParam(p.id, m._rowKey || m.id, 'thinking', $event.target.checked || undefined)" />
                      <span class="qs-switch-track"></span>
                      <span class="qs-switch-knob"></span>
                    </label>
                  </div>
                </div>
              </template>
              <template x-if="$store.app.getDraft(p.id).type === 'gemini'">
                <div class="qs-item">
                  <div class="qs-row">
                    <span class="qs-label">Effort Levels</span>
                    <label class="qs-switch">
                      <input type="checkbox" x-bind:checked="Array.isArray(m.parameters?.effort)" x-on:change={`$store.app.setEditParam(p.id, m._rowKey || m.id, 'effort', $event.target.checked ? ${JSON.stringify(QS_LEVELS_GEMINI)} : undefined)`} />
                      <span class="qs-switch-track"></span>
                      <span class="qs-switch-knob"></span>
                    </label>
                  </div>
                  <template x-if="Array.isArray(m.parameters?.effort)">
                    <div class="qs-item-body">
                      <div class="qs-chips">
                        {QS_LEVELS_GEMINI.map(lv => (
                          <label class="qs-chip" key={lv}>
                            <input type="checkbox" x-bind:checked={`!!m.parameters?.effort?.includes('${lv}')`} x-on:change={`$store.app.toggleEditParamArrayItem(p.id, m._rowKey || m.id, 'effort', '${lv}', $event.target.checked)`} />
                            <span>{lv}</span>
                          </label>
                        ))}
                      </div>
                    </div>
                  </template>
                </div>
              </template>

              {/* OpenAI: Reasoning Levels */}
              <template x-if="$store.app.getDraft(p.id).type === 'openai-chat' || $store.app.getDraft(p.id).type === 'openai-responses'">
                <div class="qs-item">
                  <div class="qs-row">
                    <span class="qs-label">Reasoning Levels</span>
                    <label class="qs-switch">
                      <input type="checkbox" x-bind:checked="Array.isArray(m.parameters?.reasoning)" x-on:change={`$store.app.setEditParam(p.id, m._rowKey || m.id, 'reasoning', $event.target.checked ? ${JSON.stringify(QS_LEVELS_OPENAI)} : undefined)`} />
                      <span class="qs-switch-track"></span>
                      <span class="qs-switch-knob"></span>
                    </label>
                  </div>
                  <template x-if="Array.isArray(m.parameters?.reasoning)">
                    <div class="qs-item-body">
                      <div class="qs-chips">
                        {QS_LEVELS_OPENAI.map(lv => (
                          <label class="qs-chip" key={lv}>
                            <input type="checkbox" x-bind:checked={`!!m.parameters?.reasoning?.includes('${lv}')`} x-on:change={`$store.app.toggleEditParamArrayItem(p.id, m._rowKey || m.id, 'reasoning', '${lv}', $event.target.checked)`} />
                            <span>{lv}</span>
                          </label>
                        ))}
                      </div>
                    </div>
                  </template>
                </div>
              </template>

              {/* Context Options (支持 200k / 1m 回车添加) */}
              <div class="qs-item">
                <div class="qs-row">
                  <span class="qs-label">Context Options</span>
                  <label class="qs-switch">
                    <input type="checkbox" x-bind:checked="Array.isArray(m.parameters?.context)" x-on:change="$store.app.setEditParam(p.id, m._rowKey || m.id, 'context', $event.target.checked ? [Number(m.contextTokenLimit) || 200000] : undefined)" />
                    <span class="qs-switch-track"></span>
                    <span class="qs-switch-knob"></span>
                  </label>
                </div>
                <template x-if="Array.isArray(m.parameters?.context)">
                  <div class="qs-item-body">
                    <div class="qs-tags">
                      <template x-for="(cv, ci) in (m.parameters?.context || [])" x-bind:key="cv + '-' + ci">
                        <span class="qs-tag">
                          <span x-text="$store.app.fmtCtx(cv)"></span>
                          <button type="button" class="qs-tag-x" x-on:click="$store.app.removeEditParamArrayIndex(p.id, m._rowKey || m.id, 'context', ci)">&times;</button>
                        </span>
                      </template>
                      <input
                        type="text"
                        class="qs-tag-input"
                        placeholder="+ 200k / 1m"
                        {...{ 'x-on:keydown.enter.prevent': '$store.app.addEditParamContextValue(p.id, m._rowKey || m.id, $event.target.value); $event.target.value = ""' }}
                      />
                    </div>
                  </div>
                </template>
              </div>

              {/* Fast Toggle */}
              <div class="qs-item">
                <div class="qs-row">
                  <span class="qs-label">Fast Toggle</span>
                  <label class="qs-switch">
                    <input type="checkbox" x-bind:checked="m.parameters?.fast === true" x-on:change="$store.app.setEditParam(p.id, m._rowKey || m.id, 'fast', $event.target.checked || undefined)" />
                    <span class="qs-switch-track"></span>
                    <span class="qs-switch-knob"></span>
                  </label>
                </div>
              </div>
            </div>
          </div>
        </div>

        <div class="model-footer-bar">
          <button
            type="button"
            class="btn-xs ghost"
            x-on:click="$store.app.duplicateModel(p.id, m._rowKey || m.id)"
          >
            Duplicate
          </button>
          <button
            type="button"
            class="btn-xs danger"
            x-bind:class="{ 'confirming': $store.app.isConfirming('del-m:' + p.id + ':' + (m._rowKey || m.id)) }"
            x-on:click="$store.app.armOrRun('del-m:' + p.id + ':' + (m._rowKey || m.id), () => $store.app.deleteModel(p.id, m._rowKey || m.id))"
            x-text="$store.app.isConfirming('del-m:' + p.id + ':' + (m._rowKey || m.id)) ? 'Confirm remove?' : 'Remove'"
          >
          </button>
        </div>
      </div>
    </div>
  )
}
