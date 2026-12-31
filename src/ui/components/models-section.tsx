import { IconClose, IconDownload, IconPlus, IconSearch } from './icons'
import { ModelCard } from './model-card'

/** Models 子区域 — 支持远程拉取筛选、多选批量导入、一键启停与排序 */
export function ModelsSection() {
  return (
    <div class="models-section">
      <div class="models-header">
        <div class="models-title-wrap">
          <span class="models-title">Models</span>
          <span class="models-count-pill" title="Enabled / total models" x-text="$store.app.modelCountLabel(p.id)"></span>
        </div>
        <div class="models-header-actions">
          <button
            type="button"
            class="btn-xs ghost"
            x-show="$store.app.hasLegacyModelIds(p.id)"
            x-on:click="$store.app.normalizeProviderModelIds(p.id)"
            title="Replace random model-xxxxxx IDs with semantic IDs (preserving old IDs as aliases)"
          >
            Clean IDs
          </button>
          <button
            type="button"
            class="btn-xs ghost"
            x-show="($store.app.getDraft(p.id).models || []).length > 0"
            x-on:click="$store.app.toggleAllModels(p.id)"
            x-text="$store.app.allModelsEnabled(p.id) ? 'All Off' : 'All On'"
            title="Enable or disable all models in this provider"
          >
          </button>
          <button
            type="button"
            class="btn-xs secondary"
            x-bind:disabled="!!$store.app.remoteModels[p.id]?.loading"
            x-on:click="$store.app.fetchRemoteModels(p.id)"
            title="Fetch available models from endpoint"
          >
            <IconDownload size={11} />
            <span x-text="$store.app.remoteModels[p.id]?.loading ? 'Fetching...' : 'Fetch'"></span>
          </button>
          <button
            type="button"
            class="btn-xs secondary"
            x-on:click="$store.app.addModel(p.id)"
            title="Add a model manually"
          >
            <IconPlus size={11} />
            <span>Model</span>
          </button>
        </div>
      </div>

      {/* Fetch 错误内联提示 (不依赖一闪而过的 Toast) */}
      <template x-if="$store.app.remoteModels[p.id]?.error">
        <div class="inline-alert error">
          <span class="inline-alert-text" x-text="$store.app.remoteModels[p.id].error"></span>
          <button
            type="button"
            class="icon-btn xs"
            title="Dismiss"
            x-on:click="$store.app.dismissRemoteModels(p.id)"
          >
            <IconClose size={11} />
          </button>
        </div>
      </template>

      {/* Remote models 筛选 + 多选批量导入面板 */}
      <template x-if="$store.app.remoteModels[p.id]?.models?.length > 0">
        <div class="remote-models-panel">
          <div class="remote-models-header">
            <span
              class="remote-models-title"
              x-text="'Remote (' + $store.app.filteredRemoteModels(p.id).length + '/' + $store.app.remoteModels[p.id].models.length + ')'"
            >
            </span>
            <div class="remote-models-head-actions">
              <button
                type="button"
                class="btn-xs ghost"
                x-on:click="$store.app.selectAllVisibleRemote(p.id)"
              >
                Toggle All
              </button>
              <button
                type="button"
                class="icon-btn xs"
                title="Close remote list"
                x-on:click="$store.app.dismissRemoteModels(p.id)"
              >
                <IconClose size={11} />
              </button>
            </div>
          </div>

          <div class="remote-search-bar">
            <span class="remote-search-icon"><IconSearch size={12} /></span>
            <input
              type="text"
              class="remote-search-input"
              placeholder="Filter models..."
              x-bind:value="$store.app.remoteModels[p.id]?.query || ''"
              x-on:input="$store.app.setRemoteQuery(p.id, $event.target.value)"
            />
            <button
              type="button"
              class="icon-btn xs"
              x-show="!!$store.app.remoteModels[p.id]?.query"
              x-on:click="$store.app.setRemoteQuery(p.id, '')"
              title="Clear filter"
            >
              <IconClose size={10} />
            </button>
          </div>

          <div class="remote-models-list">
            <template x-if="$store.app.filteredRemoteModels(p.id).length === 0">
              <div class="remote-empty">No models match filter</div>
            </template>
            <template x-for="rm in $store.app.filteredRemoteModels(p.id)" x-bind:key="rm.id">
              <div
                class="remote-model-item"
                x-bind:class="{ 'is-added': $store.app.isModelAlreadyAdded(p.id, rm.id), 'is-selected': !!$store.app.remoteModels[p.id]?.selected?.[rm.id] }"
                x-on:click="$store.app.toggleRemoteSelect(p.id, rm.id)"
              >
                <input
                  type="checkbox"
                  class="rm-check"
                  x-bind:checked="!!$store.app.remoteModels[p.id]?.selected?.[rm.id] || $store.app.isModelAlreadyAdded(p.id, rm.id)"
                  x-bind:disabled="$store.app.isModelAlreadyAdded(p.id, rm.id)"
                  {...{ 'x-on:click.stop': '' }}
                  x-on:change="$store.app.toggleRemoteSelect(p.id, rm.id)"
                />
                <div class="rm-info">
                  <div class="rm-id" x-text="rm.id"></div>
                  <div class="rm-meta" x-show="!!rm.catalog">
                    <span x-text="rm.catalog ? ($store.app.fmtCtx(rm.catalog.contextLimit) + (rm.catalog.reasoning ? ' · Thinking' : '') + (rm.catalog.hasImages ? ' · Vision' : '')) : ''"></span>
                  </div>
                </div>
                <span class="rm-added-pill" x-show="$store.app.isModelAlreadyAdded(p.id, rm.id)">Added</span>
                <button
                  type="button"
                  class="icon-btn xs rm-quick-add"
                  title="Add this model immediately"
                  x-show="!$store.app.isModelAlreadyAdded(p.id, rm.id)"
                  {...{ 'x-on:click.stop': '$store.app.importRemoteModel(p.id, rm)' }}
                >
                  <IconPlus size={11} />
                </button>
              </div>
            </template>
          </div>

          <div class="remote-batch-bar" x-show="$store.app.selectedRemoteCount(p.id) > 0" x-cloak>
            <button
              type="button"
              class="btn-xs"
              x-on:click="$store.app.importSelectedRemoteModels(p.id)"
              x-text="'Import ' + $store.app.selectedRemoteCount(p.id) + ' selected'"
            >
            </button>
            <button
              type="button"
              class="btn-xs ghost"
              x-on:click="$store.app.remoteModels[p.id].selected = {}"
            >
              Clear
            </button>
          </div>
        </div>
      </template>

      <template x-if="!$store.app.getDraft(p.id).models || $store.app.getDraft(p.id).models.length === 0">
        <div class="model-empty">
          No models yet. Click
          {' '}
          <b>Fetch</b>
          {' '}
          to discover from API or
          {' '}
          <b>+ Model</b>
          {' '}
          to add manually.
        </div>
      </template>

      <div class="models-list">
        <template x-for="(m, mIdx) in ($store.app.getDraft(p.id).models || [])" x-bind:key="m._rowKey || m.id">
          <ModelCard />
        </template>
      </div>
    </div>
  )
}
