import { IconPlus } from './icons'
import { ProviderAccordion } from './provider-accordion'

/** Provider 列表容器 */
export function Providers() {
  return (
    <div class="providers-list">
      <template x-if="$store.app.providers.length === 0">
        <div class="empty-card">
          <div class="empty-title">No providers configured</div>
          <div class="empty-desc">Add an Anthropic, OpenAI, or Gemini endpoint to bring your own models.</div>
          <button type="button" class="btn-sm" x-on:click="$store.app.addProvider()">
            <IconPlus size={12} />
            <span>Add Provider</span>
          </button>
        </div>
      </template>
      <template x-for="(p, pIdx) in $store.app.providers" x-bind:key="p.id">
        <ProviderAccordion />
      </template>
    </div>
  )
}
