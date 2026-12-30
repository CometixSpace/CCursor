import { IconCheck, IconChevron } from './icons'

export interface CustomSelectOption {
  value: string
  label: string
}

export interface CustomSelectProps {
  /** Alpine 表达式读取当前值 */
  valueExpr: string
  /** 选中时触发的 Alpine 表达式; $value 占位符替换为字面量值 */
  changeExpr: string
  options: CustomSelectOption[]
  placeholder?: string
  title?: string
  compact?: boolean
}

/**
 * CustomSelect — 主题感知的自定义下拉选择器 (支持完整键盘 ↑/↓/Enter/Escape 导航)
 */
export function CustomSelect({ valueExpr, changeExpr, options, placeholder, title, compact }: CustomSelectProps) {
  const labelExpr = options.reduceRight(
    (acc, opt) => `(${valueExpr})===${JSON.stringify(opt.value)}?${JSON.stringify(opt.label)}:${acc}`,
    JSON.stringify(placeholder ?? ''),
  )
  const valuesLiteral = JSON.stringify(options.map(o => o.value))
  const selectByIndexExpr = `(() => { const _vals = ${valuesLiteral}; const _v = _vals[hover]; if (_v !== undefined) { const $value = _v; ${changeExpr}; open = false; } })()`
  const openAndSyncHover = `open = !open; if (open) { const _vals = ${valuesLiteral}; const _i = _vals.indexOf(${valueExpr}); hover = _i >= 0 ? _i : 0; }`
  const navDown = `if (!open) { ${openAndSyncHover}; return; } hover = (hover + 1) % ${options.length}`
  const navUp = `if (!open) { ${openAndSyncHover}; return; } hover = (hover - 1 + ${options.length}) % ${options.length}`

  return (
    <div
      class={compact ? 'custom-select compact' : 'custom-select'}
      x-data="{ open: false, hover: 0 }"
      {...{ 'x-on:click.outside': 'open = false' }}
      {...(title ? { title } : {})}
    >
      <button
        type="button"
        class="custom-select-trigger"
        x-bind:aria-expanded="open"
        x-on:click={openAndSyncHover}
        {...{ 'x-on:keydown.arrow-down.prevent': navDown }}
        {...{ 'x-on:keydown.arrow-up.prevent': navUp }}
        {...{ 'x-on:keydown.enter.prevent': `if (open) { ${selectByIndexExpr} } else { ${openAndSyncHover} }` }}
        {...{ 'x-on:keydown.escape.prevent': 'open = false' }}
      >
        <span class="custom-select-label" x-text={labelExpr}></span>
        <span class="custom-select-caret" x-bind:class="{ 'open': open }">
          <IconChevron size={11} />
        </span>
      </button>
      <div class="custom-select-dropdown" role="listbox" x-show="open" x-cloak>
        {options.map((opt, idx) => (
          <div
            class="custom-select-option"
            role="option"
            x-bind:class={`{ 'selected': (${valueExpr}) === ${JSON.stringify(opt.value)}, 'hover': hover === ${idx} }`}
            x-on:mouseenter={`hover = ${idx}`}
            x-on:click={`${changeExpr.replaceAll('$value', JSON.stringify(opt.value))}; open = false`}
          >
            <span class="custom-select-option-text">{opt.label}</span>
            <span class="custom-select-check" x-show={`(${valueExpr}) === ${JSON.stringify(opt.value)}`}>
              <IconCheck size={12} />
            </span>
          </div>
        ))}
      </div>
    </div>
  )
}
