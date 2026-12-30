import { IconArrowDown, IconArrowUp, IconChevron, IconCopy } from './icons'
import { ModelsSection } from './models-section'
import { ProviderFields } from './provider-fields'

/** 单个 Provider 折叠卡片 — 在 x-for="(p, pIdx) in ..." 作用域内使用 */
export function ProviderAccordion() {
  return (
    <div
      class="acc"
      {...{
        'x-bind:data-provider-id': 'p.id',
        'x-bind:class': '{ \'dirty\': $store.app.isDirty(p.id), \'open\': $store.app.expanded[p.id] }',
      }}
    >
      {/* Head — 始终可见 */}
      <div class="acc-head" {...{ 'x-on:click': '$store.app.toggleExpand(p.id)' }}>
        <span class="disclosure-caret" {...{ 'x-bind:class': '{ \'open\': $store.app.expanded[p.id] }' }}>
          <IconChevron size={12} />
        </span>
        <span class="acc-title" {...{ 'x-text': '$store.app.getDraft(p.id).name || \'(unnamed)\'' }}></span>
        <span class="acc-hover-actions" {...{ 'x-on:click.stop': '' }}>
          <button
            type="button"
            class="icon-btn xs"
            title="Duplicate provider"
            {...{ 'x-on:click': '$store.app.duplicateProvider(p.id)' }}
          >
            <IconCopy size={11} />
          </button>
          <button
            type="button"
            class="icon-btn xs"
            title="Move up"
            {...{ 'x-show': '!$store.app.isNewProvider(p.id) && pIdx > 0' }}
            {...{ 'x-on:click': '$store.app.moveProvider(p.id, -1)' }}
          >
            <IconArrowUp size={11} />
          </button>
          <button
            type="button"
            class="icon-btn xs"
            title="Move down"
            {...{ 'x-show': '!$store.app.isNewProvider(p.id) && pIdx < ($store.app.state?.providers?.length || 0) - 1' }}
            {...{ 'x-on:click': '$store.app.moveProvider(p.id, 1)' }}
          >
            <IconArrowDown size={11} />
          </button>
        </span>
        <span class="acc-dot" title="Unsaved changes" {...{ 'x-show': '$store.app.isDirty(p.id)' }}></span>
        <span
          class="acc-type"
          {...{ 'x-text': '$store.app.providerMeta($store.app.getDraft(p.id).type).shortLabel' }}
        >
        </span>
        <span
          class="acc-meta"
          title="Enabled / total models"
          {...{ 'x-text': '$store.app.modelCountLabel(p.id)' }}
        >
        </span>
      </div>

      {/* Body — 可折叠 */}
      <div class="acc-body" {...{ 'x-show': '$store.app.expanded[p.id]' }} x-cloak>
        <div class="acc-content">
          <ProviderFields />
          <ModelsSection />
        </div>

        {/* Sticky 吸底保存栏 — 模型较多时仍触手可及 */}
        <div class="actions-bar sticky-actions">
          <div class="actions-left">
            <button
              type="button"
              class="btn-sm danger"
              {...{
                'x-bind:class': '{ \'confirming\': $store.app.isConfirming(\'del-p:\' + p.id) }',
                'x-on:click': '$store.app.armOrRun(\'del-p:\' + p.id, () => $store.app.deleteProvider(p.id))',
                'x-text': '$store.app.isConfirming(\'del-p:\' + p.id) ? \'Confirm?\' : \'Delete\'',
              }}
            >
            </button>
            <button
              type="button"
              class="btn-sm ghost"
              {...{
                'x-show': '$store.app.isDirty(p.id) && !$store.app.isNewProvider(p.id)',
                'x-bind:class': '{ \'confirming-soft\': $store.app.isConfirming(\'rst-p:\' + p.id) }',
                'x-on:click': '$store.app.armOrRun(\'rst-p:\' + p.id, () => $store.app.resetProvider(p.id))',
                'x-text': '$store.app.isConfirming(\'rst-p:\' + p.id) ? \'Discard?\' : \'Reset\'',
              }}
            >
            </button>
          </div>
          <div class="actions-right">
            <button
              type="button"
              class="btn-sm save-btn"
              title="Save provider (Cmd/Ctrl + S)"
              {...{
                'x-bind:disabled': '!!$store.app.savingProviders[p.id] || !$store.app.isDirty(p.id)',
                'x-on:click': '$store.app.saveProvider(p.id)',
                'x-text': '$store.app.savingProviders[p.id] ? \'Saving...\' : ($store.app.isDirty(p.id) ? \'Save\' : \'Saved\')',
              }}
            >
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
