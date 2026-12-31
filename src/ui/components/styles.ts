/**
 * Webview CSS — 原生 VS Code / Cursor 侧边栏美学与窄栏响应式体系
 *
 * 结构分层:
 *   1. Design Tokens & Base Reset
 *   2. Buttons, Icon Buttons & Inputs
 *   3. Top Unified Status Card & Section Bar
 *   4. Provider Accordion & Sticky Actions Bar
 *   5. Disclosures, KV Headers Editor & Segmented Tabs
 *   6. Models Section & Remote Fetch Multi-Select Panel
 *   7. Model Card, Capabilities Pills, Thinking Panel & Token Presets
 *   8. Autocomplete, CustomSelect & QuickSwitch
 *   9. Modal (Flex Scrollable), Web Tools & Toasts
 */
export const styles = /* css */ `
  /* ── 1. Tokens & Base ── */
  :root {
    --ui-surface: var(--vscode-editor-background, rgba(128, 128, 128, 0.06));
    --ui-surface-elevated: var(--vscode-editorWidget-background, var(--vscode-sideBar-background));
    --ui-surface-sub: color-mix(in srgb, var(--vscode-foreground) 3.5%, transparent);
    --ui-surface-chip: color-mix(in srgb, var(--vscode-foreground) 6.5%, transparent);
    --ui-surface-hover: var(--vscode-list-hoverBackground, color-mix(in srgb, var(--vscode-foreground) 7%, transparent));
    --ui-border: color-mix(in srgb, var(--vscode-foreground) 10%, transparent);
    --ui-border-soft: color-mix(in srgb, var(--vscode-foreground) 6.5%, transparent);
    --ui-input-border: color-mix(in srgb, var(--vscode-foreground) 15%, transparent);
    --ui-accent: var(--vscode-button-background, #007acc);
    --ui-accent-hover: var(--vscode-button-hoverBackground, #1177bb);
    --ui-accent-fg: var(--vscode-button-foreground, #ffffff);
    --ui-focus: var(--vscode-focusBorder, #007fd4);
    --ui-muted: var(--vscode-descriptionForeground, color-mix(in srgb, var(--vscode-foreground) 62%, transparent));
    --ui-danger: var(--vscode-errorForeground, #f48771);
    --ui-danger-bg: var(--vscode-inputValidation-errorBackground, rgba(244, 135, 113, 0.14));
    --ui-warn: var(--vscode-inputValidation-warningBorder, #cca700);
    --ui-ok: var(--vscode-testing-iconPassed, #3fb950);
    --ui-radius-sm: 4px;
    --ui-radius-md: 6px;
    --ui-radius-pill: 999px;
    --ui-ctrl-h: 26px;
    --ui-ctrl-h-sm: 22px;
  }

  * { box-sizing: border-box; }
  [x-cloak] { display: none !important; }

  body {
    margin: 0;
    padding: 10px 10px 24px;
    font-family: var(--vscode-font-family);
    font-size: 12px;
    line-height: 1.4;
    color: var(--vscode-foreground);
    background: transparent;
    -webkit-font-smoothing: antialiased;
  }

  .panel-root {
    display: flex;
    flex-direction: column;
    gap: 10px;
  }

  /* Agent Window 设置页嵌入态 — 贴合 Molten / Glass 右侧宽幅设置面板 (由外层原生容器唯一滚动) */
  html:has(body.embed-settings),
  body.embed-settings {
    overflow: hidden;
  }
  body.embed-settings {
    padding: 24px clamp(16px, 4vw, 32px) 48px;
    background: var(--vscode-sideBar-background, transparent);
    color-scheme: light dark;
  }
  body.embed-settings .actions-bar.sticky-actions {
    position: static;
  }
  body.embed-settings .modal-backdrop {
    top: var(--byok-vp-top, 0px);
    bottom: auto;
    height: var(--byok-vp-height, 100vh);
  }
  body.embed-settings .modal-dialog {
    max-height: calc(var(--byok-vp-height, 86vh) - 32px);
  }
  body.embed-settings .toast-container {
    top: calc(var(--byok-vp-top, 0px) + var(--byok-vp-height, 100vh) - 14px);
    bottom: auto;
    transform: translateY(-100%);
  }
  @media (prefers-color-scheme: dark) {
    body.embed-settings {
      --vscode-font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      --vscode-foreground: #e5e5e5;
      --vscode-sideBar-background: #181818;
      --vscode-editor-background: #1f1f1f;
      --vscode-editorWidget-background: #242424;
      --vscode-input-background: #191919;
      --vscode-input-foreground: #e5e5e5;
      --vscode-descriptionForeground: #9a9a9a;
      --vscode-button-background: #d97757;
      --vscode-button-hoverBackground: #e28668;
      --vscode-button-foreground: #ffffff;
    }
  }
  @media (prefers-color-scheme: light) {
    body.embed-settings {
      --vscode-font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      --vscode-foreground: #1f1f1f;
      --vscode-sideBar-background: #fafafa;
      --vscode-editor-background: #ffffff;
      --vscode-editorWidget-background: #ffffff;
      --vscode-input-background: #ffffff;
      --vscode-input-foreground: #1f1f1f;
      --vscode-descriptionForeground: #666666;
      --vscode-button-background: #c86446;
      --vscode-button-hoverBackground: #b75639;
      --vscode-button-foreground: #ffffff;
    }
  }
  body.embed-settings .panel-root {
    max-width: 720px;
    width: 100%;
    margin: 0 auto;
    gap: 14px;
  }
  .embed-header {
    display: flex;
    flex-direction: column;
    gap: 4px;
    padding-bottom: 4px;
  }
  .embed-title {
    margin: 0;
    font-size: 18px;
    font-weight: 600;
    letter-spacing: -0.01em;
    color: var(--vscode-foreground);
  }
  .embed-desc {
    margin: 0;
    font-size: 12px;
    color: var(--ui-muted);
  }

  .icon {
    display: inline-block;
    flex-shrink: 0;
    vertical-align: middle;
  }

  /* ── 2. Buttons & Form Controls ── */
  button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 4px;
    height: var(--ui-ctrl-h);
    padding: 0 10px;
    border: 1px solid transparent;
    border-radius: var(--ui-radius-sm);
    background: var(--ui-accent);
    color: var(--ui-accent-fg);
    font-family: inherit;
    font-size: 11.5px;
    font-weight: 500;
    line-height: 1;
    cursor: pointer;
    white-space: nowrap;
    transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease, opacity 120ms ease;
  }
  button:hover:not(:disabled) { background: var(--ui-accent-hover); }
  button:focus-visible { outline: 1px solid var(--ui-focus); outline-offset: 1px; }
  button:disabled { opacity: 0.45; cursor: not-allowed; }

  button.btn-sm { height: 24px; padding: 0 9px; font-size: 11px; }
  button.btn-xs { height: 22px; padding: 0 7px; font-size: 11px; }

  button.secondary {
    background: var(--vscode-button-secondaryBackground, var(--ui-surface-chip));
    color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
    border-color: transparent;
  }
  button.secondary:hover:not(:disabled) {
    background: var(--vscode-button-secondaryHoverBackground, var(--ui-surface-hover));
  }

  button.primary-soft {
    background: var(--ui-accent);
    color: var(--ui-accent-fg);
  }

  button.ghost {
    background: transparent;
    color: var(--ui-muted);
    padding: 0 7px;
  }
  button.ghost:hover:not(:disabled) {
    background: var(--ui-surface-hover);
    color: var(--vscode-foreground);
  }
  button.ghost.confirming-soft {
    background: color-mix(in srgb, var(--ui-warn) 18%, transparent);
    border-color: var(--ui-warn);
    color: var(--vscode-foreground);
  }

  button.danger {
    background: transparent;
    color: var(--ui-danger);
    padding: 0 7px;
  }
  button.danger:hover:not(:disabled) {
    background: var(--ui-danger-bg);
  }
  button.danger.confirming {
    background: var(--ui-danger-bg);
    border-color: var(--ui-danger);
    color: var(--ui-danger);
    font-weight: 600;
  }

  button.icon-btn {
    width: 24px;
    height: 24px;
    padding: 0;
    background: transparent;
    color: var(--ui-muted);
    border-radius: var(--ui-radius-sm);
  }
  button.icon-btn.xs { width: 20px; height: 20px; }
  button.icon-btn:hover:not(:disabled) {
    background: var(--ui-surface-hover);
    color: var(--vscode-foreground);
  }

  input:not([type=checkbox]):not([type=radio]),
  textarea {
    width: 100%;
    background: var(--vscode-input-background);
    color: var(--vscode-input-foreground);
    border: 1px solid var(--ui-input-border);
    border-radius: var(--ui-radius-sm);
    padding: 4px 8px;
    font-size: 12px;
    font-family: inherit;
    line-height: 1.4;
    outline: none;
    transition: border-color 120ms ease, background-color 120ms ease;
  }
  input:not([type=checkbox]):not([type=radio]) {
    height: var(--ui-ctrl-h);
  }
  textarea {
    min-height: 52px;
    resize: vertical;
  }
  input.mono-input, textarea.mono-input {
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: 11.5px;
  }
  input:not([type=checkbox]):not([type=radio]):focus,
  textarea:focus {
    border-color: var(--ui-focus);
  }
  input::placeholder, textarea::placeholder {
    color: var(--vscode-input-placeholderForeground, var(--ui-muted));
    opacity: 0.78;
  }
  input:not([type=checkbox]):not([type=radio]):disabled,
  textarea:disabled {
    opacity: 0.5;
    color: var(--vscode-disabledForeground, var(--ui-muted));
    border-style: dashed;
    text-decoration: line-through;
    cursor: not-allowed;
  }
  input.invalid, textarea.invalid {
    border-color: var(--vscode-inputValidation-errorBorder, var(--ui-danger));
  }

  /* 统一自定义 Checkbox / Radio 外观 — 避免 Chromium 原生白底刺眼方块 */
  input[type=checkbox],
  input[type=radio] {
    appearance: none;
    -webkit-appearance: none;
    position: relative;
    flex-shrink: 0;
    width: 14px;
    height: 14px;
    margin: 0;
    padding: 0;
    background: var(--vscode-checkbox-background, var(--vscode-input-background));
    border: 1px solid var(--ui-input-border);
    cursor: pointer;
    vertical-align: middle;
    transition: background-color 120ms ease, border-color 120ms ease;
  }
  input[type=checkbox] { border-radius: 3px; }
  input[type=radio] { border-radius: 50%; }
  input[type=checkbox]:hover:not(:disabled),
  input[type=radio]:hover:not(:disabled) {
    border-color: color-mix(in srgb, var(--vscode-foreground) 35%, transparent);
  }
  input[type=checkbox]:focus-visible,
  input[type=radio]:focus-visible {
    outline: 1px solid var(--ui-focus);
    outline-offset: 1px;
  }
  input[type=checkbox]:checked {
    background: var(--ui-accent);
    border-color: var(--ui-accent);
  }
  input[type=checkbox]:checked::after {
    content: "";
    position: absolute;
    left: 4px;
    top: 1.5px;
    width: 4px;
    height: 7.5px;
    border: solid var(--ui-accent-fg);
    border-width: 0 1.6px 1.6px 0;
    transform: rotate(42deg);
  }
  input[type=radio]:checked {
    border-color: var(--ui-accent);
    background: color-mix(in srgb, var(--ui-accent) 16%, transparent);
  }
  input[type=radio]:checked::after {
    content: "";
    position: absolute;
    inset: 3px;
    border-radius: 50%;
    background: var(--ui-accent);
  }
  input[type=checkbox]:disabled,
  input[type=radio]:disabled {
    opacity: 0.45;
    cursor: not-allowed;
  }

  /* ── 3. Top Unified Status Card & Section Bar ── */
  .status-card {
    background: var(--ui-surface);
    border: 1px solid var(--ui-border);
    border-radius: var(--ui-radius-md);
    overflow: hidden;
  }
  .status-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 9px 10px;
  }
  .status-row-server {
    padding: 7px 10px;
    background: var(--ui-surface-sub);
    border-top: 1px solid var(--ui-border-soft);
  }
  .status-info {
    min-width: 0;
    flex: 1;
  }
  .status-title-line {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .status-title {
    font-size: 12px;
    font-weight: 600;
    white-space: nowrap;
  }
  .version-pill {
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: 10px;
    color: var(--ui-muted);
    background: var(--ui-surface-chip);
    border-radius: var(--ui-radius-pill);
    padding: 0 6px;
    line-height: 16px;
  }
  .status-sub {
    font-size: 11px;
    color: var(--ui-muted);
    margin-top: 2px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .status-server-info {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    font-size: 11.5px;
    color: var(--vscode-foreground);
  }
  .status-server-text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .status-dot {
    width: 7px;
    height: 7px;
    border-radius: 50%;
    flex-shrink: 0;
  }
  .status-dot.dot-on,
  .status-dot.dot-online {
    background: var(--ui-ok);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--ui-ok) 22%, transparent);
  }
  .status-dot.dot-warn {
    background: var(--ui-warn);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--ui-warn) 22%, transparent);
  }
  .status-dot.dot-offline {
    background: var(--ui-danger);
  }
  .status-dot.dot-muted {
    background: var(--ui-muted);
    opacity: 0.6;
  }

  .status-toggle-btn {
    height: 24px;
    padding: 0 10px;
    font-size: 11px;
    flex-shrink: 0;
  }
  .status-toggle-btn.is-on {
    background: var(--vscode-button-secondaryBackground, var(--ui-surface-chip));
    color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
    border-color: transparent;
  }
  .status-toggle-btn.is-on:hover {
    background: var(--vscode-button-secondaryHoverBackground, var(--ui-surface-hover));
  }
  .status-toggle-btn.is-off {
    background: var(--ui-accent);
    color: var(--ui-accent-fg);
  }

  .section-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    padding: 2px 2px 0;
  }
  .section-heading {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.4px;
    color: var(--vscode-sideBarSectionHeader-foreground, var(--ui-muted));
  }
  .section-count {
    font-size: 10.5px;
    font-weight: 500;
    padding: 0 5px;
    line-height: 16px;
    border-radius: var(--ui-radius-pill);
    background: var(--ui-surface-sub);
    color: var(--ui-muted);
  }
  .section-actions {
    display: flex;
    align-items: center;
    gap: 5px;
  }
  .webtools-btn .count-badge {
    font-size: 10px;
    font-weight: 600;
    padding: 0 4px;
    line-height: 14px;
    border-radius: var(--ui-radius-pill);
    background: color-mix(in srgb, var(--ui-accent) 24%, transparent);
    color: var(--vscode-foreground);
  }

  /* ── 4. Providers List, Accordion & Sticky Bar ── */
  .providers-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .empty-card {
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
    gap: 6px;
    padding: 22px 14px;
    border: 1px dashed var(--ui-border);
    border-radius: var(--ui-radius-md);
    background: var(--ui-surface-sub);
  }
  .empty-title { font-size: 12px; font-weight: 600; }
  .empty-desc { font-size: 11px; color: var(--ui-muted); max-width: 240px; margin-bottom: 4px; }

  .acc {
    background: var(--ui-surface);
    border: 1px solid var(--ui-border);
    border-radius: var(--ui-radius-md);
    transition: border-color 150ms ease;
  }
  .acc-head {
    display: flex;
    align-items: center;
    gap: 6px;
    min-height: 34px;
    padding: 5px 8px;
    cursor: pointer;
    user-select: none;
    border-radius: var(--ui-radius-md);
  }
  .acc.open > .acc-head {
    border-bottom-left-radius: 0;
    border-bottom-right-radius: 0;
  }
  .acc-head:hover { background: var(--ui-surface-hover); }

  .disclosure-caret {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--ui-muted);
    transition: transform 140ms ease;
    flex-shrink: 0;
  }
  .disclosure-caret.open { transform: rotate(90deg); }

  .acc-title {
    flex: 1;
    min-width: 0;
    font-size: 12px;
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .acc-type {
    font-size: 10px;
    font-weight: 500;
    padding: 1px 6px;
    border-radius: var(--ui-radius-pill);
    background: var(--ui-surface-chip);
    color: var(--ui-muted);
    flex-shrink: 0;
  }
  .acc-meta {
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: 10.5px;
    color: var(--ui-muted);
    flex-shrink: 0;
  }
  .acc-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--ui-warn);
    flex-shrink: 0;
  }
  .acc-hover-actions,
  .model-hover-actions {
    display: flex;
    align-items: center;
    gap: 1px;
    opacity: 0;
    transition: opacity 120ms ease;
  }
  .acc-head:hover .acc-hover-actions,
  .acc-head:focus-within .acc-hover-actions,
  .model-head:hover .model-hover-actions,
  .model-head:focus-within .model-hover-actions {
    opacity: 1;
  }

  .acc-body {
    border-top: 1px solid var(--ui-border-soft);
  }
  .acc-content {
    padding: 10px 10px 8px;
    container-type: inline-size;
    container-name: provider-body;
  }

  .actions-bar.sticky-actions {
    position: sticky;
    bottom: 0;
    z-index: 6;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    padding: 7px 10px;
    background: var(--ui-surface);
    border-top: 1px solid var(--ui-border-soft);
    border-bottom-left-radius: var(--ui-radius-md);
    border-bottom-right-radius: var(--ui-radius-md);
  }
  .actions-left, .actions-right {
    display: flex;
    align-items: center;
    gap: 4px;
  }
  .save-btn { min-width: 58px; }

  /* ── 5. Fields, Container-Responsive Rows, Disclosures & KV Headers ── */
  .provider-fields {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }

  .field {
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }
  .field-label {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 11px;
    font-weight: 500;
    color: var(--ui-muted);
    margin: 0;
  }
  .field-label-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }
  .req-mark {
    color: var(--ui-danger);
    font-weight: 600;
  }
  .label-hint {
    font-size: 10px;
    font-weight: 400;
    opacity: 0.72;
  }

  .field-row {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }
  .field-row.single-col {
    grid-template-columns: minmax(0, 1fr);
  }
  @container provider-body (max-width: 270px) {
    .field-row {
      grid-template-columns: minmax(0, 1fr);
    }
  }

  .err {
    color: var(--ui-danger);
    font-size: 10.5px;
    line-height: 1.3;
  }
  .err-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--ui-danger);
    flex-shrink: 0;
  }

  .input-reveal {
    position: relative;
    display: flex;
    align-items: center;
  }
  .input-reveal input { padding-right: 28px; }
  .reveal-btn {
    position: absolute;
    right: 2px;
    top: 50%;
    transform: translateY(-50%);
    width: 22px;
    height: 22px;
    padding: 0;
    background: transparent;
    color: var(--ui-muted);
  }
  .reveal-btn:hover { background: var(--ui-surface-hover); color: var(--vscode-foreground); }

  /* Disclosures (Advanced / More Options) — 色调分层，去突兀边框 */
  .disclosure {
    border: none;
    border-radius: var(--ui-radius-sm);
    background: var(--ui-surface-sub);
  }
  .disclosure.subtle {
    background: var(--ui-surface-sub);
  }
  .disclosure-head {
    display: flex;
    align-items: center;
    gap: 6px;
    width: 100%;
    height: 28px;
    padding: 0 8px;
    background: transparent;
    color: var(--vscode-foreground);
    font-size: 11px;
    font-weight: 500;
    justify-content: flex-start;
    border-radius: var(--ui-radius-sm);
  }
  .disclosure-head:hover { background: var(--ui-surface-hover); }
  .disclosure-title { color: var(--ui-muted); }
  .disclosure-badge {
    margin-left: auto;
    font-size: 10px;
    color: var(--ui-muted);
    background: var(--ui-surface-chip);
    border-radius: var(--ui-radius-pill);
    padding: 0 6px;
    line-height: 16px;
    max-width: 130px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .disclosure-body {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 8px;
    border-top: 1px solid var(--ui-border-soft);
  }

  /* Segmented Tabs (KV/JSON, Level/Budget) */
  .seg-tabs {
    display: inline-flex;
    flex-shrink: 0;
    background: var(--ui-surface);
    border: 1px solid var(--ui-border);
    border-radius: var(--ui-radius-sm);
    padding: 1px;
  }
  .seg-tab {
    height: 20px;
    padding: 0 7px;
    border: none;
    border-radius: 3px;
    background: transparent;
    color: var(--ui-muted);
    font-size: 10.5px;
    font-weight: 500;
  }
  .seg-tab:hover:not(.active) {
    background: var(--ui-surface-hover);
    color: var(--vscode-foreground);
  }
  .seg-tab.active {
    background: var(--vscode-button-secondaryBackground, var(--ui-surface-hover));
    color: var(--vscode-foreground);
    font-weight: 600;
  }

  /* KV Headers Editor */
  .kv-editor {
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .kv-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.15fr) 20px;
    gap: 4px;
    align-items: center;
  }
  .kv-row input {
    height: 24px;
    padding: 2px 6px;
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: 11px;
  }
  .kv-footer {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    padding-top: 2px;
  }
  .chip-btn {
    height: 20px;
    padding: 0 7px;
    font-size: 10.5px;
    font-weight: 500;
    border-radius: var(--ui-radius-pill);
    background: var(--ui-surface);
    border: 1px solid var(--ui-border);
    color: var(--vscode-foreground);
  }
  .chip-btn:hover { background: var(--ui-surface-hover); }
  .chip-btn.subtle {
    border-style: dashed;
    color: var(--ui-muted);
  }
  .chip-btn.subtle:hover { color: var(--vscode-foreground); border-style: solid; }

  /* ── 6. Models Section & Remote Fetch Drawer ── */
  .models-section {
    margin-top: 12px;
    padding-top: 10px;
    border-top: 1px solid var(--ui-border-soft);
    display: flex;
    flex-direction: column;
    gap: 7px;
  }
  .models-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }
  .models-title-wrap {
    display: flex;
    align-items: center;
    gap: 5px;
  }
  .models-title {
    font-size: 11px;
    font-weight: 600;
    color: var(--ui-muted);
    text-transform: uppercase;
    letter-spacing: 0.35px;
  }
  .models-count-pill {
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: 10.5px;
    color: var(--ui-muted);
    background: var(--ui-surface-sub);
    padding: 0 5px;
    line-height: 16px;
    border-radius: var(--ui-radius-pill);
  }
  .models-header-actions {
    display: flex;
    align-items: center;
    gap: 4px;
  }

  .inline-alert {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 6px;
    padding: 6px 8px;
    border-radius: var(--ui-radius-sm);
    font-size: 11px;
    line-height: 1.35;
  }
  .inline-alert.error {
    background: var(--ui-danger-bg);
    border: 1px solid color-mix(in srgb, var(--ui-danger) 55%, transparent);
    color: var(--ui-danger);
  }
  .inline-alert-text { flex: 1; word-break: break-word; }

  .remote-models-panel {
    border: 1px solid var(--ui-border);
    border-radius: var(--ui-radius-sm);
    background: var(--ui-surface-elevated);
    overflow: hidden;
  }
  .remote-models-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    padding: 5px 8px;
    background: var(--ui-surface-sub);
    border-bottom: 1px solid var(--ui-border-soft);
  }
  .remote-models-title {
    font-size: 11px;
    font-weight: 600;
    color: var(--ui-muted);
  }
  .remote-models-head-actions {
    display: flex;
    align-items: center;
    gap: 2px;
  }
  .remote-search-bar {
    display: flex;
    align-items: center;
    gap: 4px;
    padding: 4px 6px;
    border-bottom: 1px solid var(--ui-border-soft);
    background: var(--vscode-input-background);
  }
  .remote-search-icon {
    color: var(--ui-muted);
    display: inline-flex;
  }
  .remote-search-input {
    border: none !important;
    background: transparent !important;
    height: 20px !important;
    padding: 0 2px !important;
    font-size: 11.5px !important;
  }
  .remote-models-list {
    max-height: 210px;
    overflow-y: auto;
  }
  .remote-empty {
    padding: 12px 8px;
    text-align: center;
    font-size: 11px;
    color: var(--ui-muted);
  }
  .remote-model-item {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 5px 8px;
    cursor: pointer;
    border-bottom: 1px solid var(--ui-border-soft);
    transition: background-color 100ms ease;
  }
  .remote-model-item:last-child { border-bottom: none; }
  .remote-model-item:hover { background: var(--ui-surface-hover); }
  .remote-model-item.is-selected {
    background: color-mix(in srgb, var(--ui-accent) 12%, transparent);
  }
  .remote-model-item.is-added {
    opacity: 0.58;
    cursor: default;
  }
  .rm-check { flex-shrink: 0; cursor: pointer; }
  .rm-info { flex: 1; min-width: 0; }
  .rm-id {
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: 11px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .rm-meta {
    font-size: 10px;
    color: var(--ui-muted);
    margin-top: 1px;
  }
  .rm-added-pill {
    font-size: 9.5px;
    font-weight: 500;
    padding: 1px 6px;
    border-radius: var(--ui-radius-pill);
    background: var(--ui-surface-sub);
    color: var(--ui-muted);
    flex-shrink: 0;
  }
  .rm-quick-add {
    opacity: 0.55;
    flex-shrink: 0;
  }
  .remote-model-item:hover .rm-quick-add { opacity: 1; }
  .remote-batch-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    padding: 6px 8px;
    background: var(--ui-surface-sub);
    border-top: 1px solid var(--ui-border-soft);
  }

  .model-empty {
    font-size: 11px;
    color: var(--ui-muted);
    padding: 10px 8px;
    text-align: center;
    border: 1px dashed var(--ui-border-soft);
    border-radius: var(--ui-radius-sm);
  }

  .models-list {
    display: flex;
    flex-direction: column;
    gap: 5px;
  }

  /* ── 7. Model Card, Capabilities Pills, Thinking & Token Presets ── */
  .model-item {
    border: 1px solid var(--ui-border-soft);
    border-radius: var(--ui-radius-md);
    background: var(--ui-surface-sub);
    transition: background-color 120ms ease, border-color 120ms ease;
  }
  .model-item.open {
    border-color: var(--ui-border);
    background: color-mix(in srgb, var(--vscode-foreground) 2.5%, var(--ui-surface));
  }
  .model-item.has-error {
    border-color: color-mix(in srgb, var(--ui-danger) 55%, transparent);
  }
  .model-item.is-disabled .model-title {
    opacity: 0.55;
  }

  .model-head {
    display: flex;
    align-items: center;
    gap: 5px;
    min-height: 30px;
    padding: 4px 7px;
    cursor: pointer;
    user-select: none;
    border-radius: var(--ui-radius-md);
  }
  .model-item.open > .model-head {
    border-bottom-left-radius: 0;
    border-bottom-right-radius: 0;
  }
  .model-head:hover { background: var(--ui-surface-hover); }

  .model-title {
    flex: 1;
    min-width: 0;
    font-size: 11.5px;
    font-weight: 500;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .model-ctx-pill {
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: 10px;
    color: var(--ui-muted);
    padding: 0 6px;
    line-height: 16px;
    border-radius: var(--ui-radius-pill);
    background: var(--ui-surface-chip);
    flex-shrink: 0;
  }

  .model-body {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 8px;
    border-top: 1px solid var(--ui-border-soft);
  }

  /* Toggle Switch (defaultOn) */
  .model-switch {
    position: relative;
    display: inline-block;
    width: 30px;
    height: 17px;
    flex: 0 0 30px;
    cursor: pointer;
    margin: 0;
  }
  .model-switch input {
    position: absolute;
    inset: 0;
    width: 100%;
    height: 100%;
    border: none;
    opacity: 0;
    cursor: pointer;
    z-index: 3;
  }
  .model-switch-track {
    position: absolute;
    inset: 0;
    background: color-mix(in srgb, var(--vscode-foreground) 16%, transparent);
    border: 1px solid var(--ui-border);
    border-radius: 9px;
    transition: background-color 150ms ease, border-color 150ms ease;
    pointer-events: none;
  }
  .model-switch-knob {
    position: absolute;
    left: 2.5px;
    top: 2.5px;
    width: 12px;
    height: 12px;
    background: var(--vscode-foreground);
    opacity: 0.78;
    border-radius: 50%;
    transition: transform 170ms ease, background-color 150ms ease, opacity 150ms ease;
    pointer-events: none;
  }
  .model-switch input:checked ~ .model-switch-track {
    background: var(--ui-accent);
    border-color: var(--ui-accent);
  }
  .model-switch input:checked ~ .model-switch-knob {
    transform: translateX(13px);
    background: var(--ui-accent-fg);
    opacity: 1;
  }
  .model-switch:hover .model-switch-track { border-color: var(--ui-focus); }

  /* Capabilities Pills */
  .cap-pills {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
  }
  .cap-pill {
    position: relative;
    display: inline-flex;
    align-items: center;
    height: 22px;
    padding: 0 8px;
    border-radius: var(--ui-radius-pill);
    border: 1px solid var(--ui-border);
    background: transparent;
    color: var(--ui-muted);
    font-size: 11px;
    font-weight: 500;
    cursor: pointer;
    user-select: none;
    transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
  }
  .cap-pill input {
    position: absolute;
    opacity: 0;
    width: 0;
    height: 0;
  }
  .cap-pill:hover {
    background: var(--ui-surface-hover);
    color: var(--vscode-foreground);
  }
  .cap-pill:has(input:checked) {
    background: color-mix(in srgb, var(--ui-accent) 18%, transparent);
    border-color: color-mix(in srgb, var(--ui-accent) 65%, transparent);
    color: var(--vscode-foreground);
  }
  .cap-pill.accent:has(input:checked) {
    background: color-mix(in srgb, var(--ui-accent) 26%, transparent);
    border-color: var(--ui-accent);
  }
  .cap-pill:has(input:focus-visible) {
    outline: 1px solid var(--ui-focus);
    outline-offset: 1px;
  }

  /* Dedicated Thinking Panel — 无冗余外框，依靠柔和底色分组 */
  .thinking-panel {
    background: var(--ui-surface-sub);
    border: none;
    border-radius: var(--ui-radius-sm);
    padding: 7px 8px;
  }
  .thinking-panel-inner {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .thinking-row {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .thinking-inline-label {
    font-size: 11px;
    color: var(--ui-muted);
    flex-shrink: 0;
  }
  .thinking-control {
    flex: 1;
    min-width: 0;
  }

  /* Token Input with Formatted Badge & Quick Presets */
  .token-input-wrap {
    position: relative;
    display: flex;
    align-items: center;
  }
  .token-input-wrap input {
    padding-right: 46px;
  }
  .token-badge {
    position: absolute;
    right: 5px;
    top: 50%;
    transform: translateY(-50%);
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: 10px;
    font-weight: 500;
    color: var(--ui-muted);
    background: var(--ui-surface-chip);
    border-radius: 3px;
    padding: 0 5px;
    line-height: 16px;
    pointer-events: none;
  }
  .preset-chips {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
  }
  .preset-chip {
    height: 18px;
    padding: 0 6px;
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: 10px;
    font-weight: 500;
    border-radius: 3px;
    background: var(--ui-surface-chip);
    border: 1px solid transparent;
    color: var(--ui-muted);
  }
  .preset-chip:hover {
    background: var(--ui-surface-hover);
    color: var(--vscode-foreground);
  }
  .preset-chip.active {
    background: color-mix(in srgb, var(--ui-accent) 20%, transparent);
    border-color: color-mix(in srgb, var(--ui-accent) 55%, transparent);
    color: var(--vscode-foreground);
  }

  .omit-toggle {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 10.5px;
    color: var(--ui-muted);
    cursor: pointer;
    user-select: none;
  }
  .omit-toggle input[type=checkbox] {
    width: 13px;
    height: 13px;
  }
  .omit-toggle input[type=checkbox]:checked::after {
    left: 3.5px;
    top: 1px;
    width: 3.5px;
    height: 7px;
  }
  .omit-toggle:hover { color: var(--vscode-foreground); }

  .model-footer-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding-top: 6px;
    border-top: 1px solid var(--ui-border-soft);
  }

  /* ── 8. Autocomplete, CustomSelect & QuickSwitch ── */
  .autocomplete { position: relative; }
  .ac-input-wrap { display: flex; align-items: stretch; }
  .ac-input-wrap input {
    flex: 1;
    min-width: 0;
    border-top-right-radius: 0;
    border-bottom-right-radius: 0;
    border-right: none;
  }
  .ac-toggle {
    width: 26px;
    height: var(--ui-ctrl-h);
    padding: 0;
    border: 1px solid var(--ui-input-border);
    border-left: 1px solid var(--ui-border-soft);
    border-radius: 0 var(--ui-radius-sm) var(--ui-radius-sm) 0;
    background: var(--vscode-input-background);
    color: var(--ui-muted);
  }
  .ac-toggle:hover {
    background: var(--ui-surface-hover);
    color: var(--vscode-foreground);
  }
  .ac-toggle-caret {
    display: inline-flex;
    transform: rotate(90deg);
    transition: transform 140ms ease;
  }
  .ac-toggle-caret.open { transform: rotate(-90deg); }

  .autocomplete-list {
    position: absolute;
    top: calc(100% + 2px);
    left: 0;
    right: 0;
    z-index: 30;
    background: var(--vscode-quickInput-background, var(--ui-surface-elevated));
    border: 1px solid var(--ui-border);
    border-radius: var(--ui-radius-sm);
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.28);
    max-height: 210px;
    overflow-y: auto;
  }
  .ac-loading {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 12px 0;
  }
  @keyframes ac-spin { to { transform: rotate(360deg); } }
  .ac-spinner {
    width: 15px;
    height: 15px;
    border: 2px solid var(--ui-border);
    border-top-color: var(--ui-focus);
    border-radius: 50%;
    animation: ac-spin 0.6s linear infinite;
  }
  .ac-empty {
    padding: 10px;
    text-align: center;
    font-size: 11px;
    color: var(--ui-muted);
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 6px;
  }
  .ac-refresh-link {
    background: transparent;
    border: none;
    padding: 2px 6px;
    height: auto;
    font-size: 10.5px;
    color: var(--vscode-textLink-foreground, var(--ui-accent));
    border-radius: var(--ui-radius-xs);
  }
  .ac-refresh-link:hover:not(:disabled) {
    background: var(--ui-surface-hover);
    text-decoration: underline;
  }
  .ac-refresh-link:disabled {
    opacity: 0.6;
    cursor: default;
  }
  .autocomplete-item {
    padding: 6px 8px;
    cursor: pointer;
    border-bottom: 1px solid var(--ui-border-soft);
  }
  .autocomplete-item:last-child { border-bottom: none; }
  .autocomplete-item:hover,
  .autocomplete-item.selected { background: var(--ui-surface-hover); }
  .autocomplete-item .ac-name {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    font-size: 11.5px;
    font-weight: 500;
  }
  .autocomplete-item .ac-provider {
    font-size: 10px;
    font-weight: 400;
    color: var(--ui-muted);
    flex-shrink: 0;
  }
  .autocomplete-item .ac-id {
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: 10.5px;
    color: var(--ui-muted);
    margin-top: 1px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .autocomplete-item .ac-meta {
    font-size: 10px;
    color: var(--ui-muted);
    opacity: 0.82;
    margin-top: 1px;
  }

  /* CustomSelect */
  .custom-select { position: relative; width: 100%; }
  .custom-select-trigger {
    display: flex;
    align-items: center;
    justify-content: space-between;
    width: 100%;
    height: var(--ui-ctrl-h);
    padding: 0 8px;
    background: var(--vscode-input-background);
    color: var(--vscode-input-foreground);
    border: 1px solid var(--ui-input-border);
    border-radius: var(--ui-radius-sm);
    font-size: 12px;
    font-weight: 400;
    text-align: left;
  }
  .custom-select.compact .custom-select-trigger {
    height: 24px;
    font-size: 11.5px;
  }
  .custom-select-trigger:hover { border-color: var(--ui-focus); background: var(--vscode-input-background); }
  .custom-select-trigger:focus { outline: none; border-color: var(--ui-focus); }
  .custom-select-label {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .custom-select-caret {
    display: inline-flex;
    color: var(--ui-muted);
    transform: rotate(90deg);
    transition: transform 140ms ease;
    margin-left: 4px;
  }
  .custom-select-caret.open { transform: rotate(-90deg); }
  .custom-select-dropdown {
    position: absolute;
    top: calc(100% + 2px);
    left: 0;
    right: 0;
    z-index: 50;
    background: var(--vscode-quickInput-background, var(--ui-surface-elevated));
    border: 1px solid var(--ui-border);
    border-radius: var(--ui-radius-sm);
    box-shadow: 0 4px 14px rgba(0, 0, 0, 0.28);
    max-height: 220px;
    overflow-y: auto;
    padding: 3px;
  }
  .custom-select-option {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    padding: 5px 7px;
    border-radius: 3px;
    font-size: 11.5px;
    cursor: pointer;
    color: var(--vscode-foreground);
  }
  .custom-select-option-text {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .custom-select-check {
    display: inline-flex;
    color: var(--ui-accent);
    flex-shrink: 0;
  }
  .custom-select-option.hover,
  .custom-select-option:hover { background: var(--ui-surface-hover); }
  .custom-select-option.selected {
    background: var(--vscode-list-activeSelectionBackground, color-mix(in srgb, var(--ui-accent) 22%, transparent));
    color: var(--vscode-list-activeSelectionForeground, var(--vscode-foreground));
  }
  .custom-select-option.selected .custom-select-check { color: currentColor; }

  /* Model ID aliases chips */
  .alias-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px;
    margin-top: 4px;
  }
  .alias-label {
    font-size: 10px;
    color: var(--ui-muted);
    margin-right: 2px;
  }
  .alias-chip {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    padding: 1px 6px;
    border-radius: var(--ui-radius-pill);
    background: var(--ui-surface-sub);
    border: 1px solid var(--ui-border-soft);
    color: var(--ui-muted);
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: 10px;
  }

  /* QuickSwitch inline list */
  .qs-list {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .qs-list-title {
    font-size: 10.5px;
    font-weight: 600;
    color: var(--ui-muted);
    margin-bottom: 2px;
  }
  .qs-item {
    border-radius: var(--ui-radius-sm);
    background: var(--ui-surface-sub);
    overflow: hidden;
  }
  .qs-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 5px 8px;
  }
  .qs-label { font-size: 11.5px; font-weight: 500; }
  .qs-item-body {
    padding: 5px 8px 7px;
    border-top: 1px solid var(--ui-border-soft);
  }
  .qs-switch {
    position: relative;
    display: inline-flex;
    align-items: center;
    cursor: pointer;
    flex-shrink: 0;
    margin: 0;
  }
  .qs-switch input { position: absolute; opacity: 0; width: 0; height: 0; }
  .qs-switch-track {
    width: 28px;
    height: 15px;
    border-radius: 8px;
    background: color-mix(in srgb, var(--vscode-foreground) 18%, transparent);
    transition: background-color 150ms ease;
  }
  .qs-switch input:checked + .qs-switch-track { background: var(--ui-accent); }
  .qs-switch-knob {
    position: absolute;
    left: 2px;
    top: 50%;
    transform: translateY(-50%);
    width: 11px;
    height: 11px;
    border-radius: 50%;
    background: #fff;
    transition: left 150ms ease;
    pointer-events: none;
  }
  .qs-switch input:checked ~ .qs-switch-knob { left: 15px; }

  .qs-chips { display: flex; flex-wrap: wrap; gap: 4px; }
  .qs-chip {
    position: relative;
    display: inline-flex;
    align-items: center;
    height: 20px;
    font-size: 10.5px;
    padding: 0 8px;
    border: 1px solid var(--ui-border);
    border-radius: var(--ui-radius-pill);
    color: var(--ui-muted);
    cursor: pointer;
    user-select: none;
    transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
  }
  .qs-chip input { position: absolute; opacity: 0; width: 0; height: 0; }
  .qs-chip:hover { background: var(--ui-surface-hover); color: var(--vscode-foreground); }
  .qs-chip:has(input:checked) {
    background: color-mix(in srgb, var(--ui-accent) 18%, transparent);
    border-color: color-mix(in srgb, var(--ui-accent) 60%, transparent);
    color: var(--vscode-foreground);
  }
  .qs-tags { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; }
  .qs-tag {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: 10.5px;
    padding: 1px 6px;
    background: var(--vscode-badge-background, var(--ui-surface-hover));
    color: var(--vscode-badge-foreground, var(--vscode-foreground));
    border-radius: 3px;
    font-weight: 500;
  }
  .qs-tag-x {
    height: auto;
    padding: 0 2px;
    background: transparent;
    color: currentColor;
    opacity: 0.7;
    font-size: 12px;
  }
  .qs-tag-x:hover { background: transparent; opacity: 1; color: var(--ui-danger); }
  .qs-tag-input {
    width: 96px !important;
    height: 22px !important;
    padding: 1px 6px !important;
    font-size: 10.5px !important;
    border-style: dashed !important;
  }

  /* ── 9. Footer, Modal (Flex Scrollable), Web Tools & Toasts ── */
  .footer-stack {
    display: flex;
    flex-direction: column;
    gap: 6px;
    padding-top: 8px;
    border-top: 1px solid var(--ui-border-soft);
  }
  .footer-catalog-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    min-height: 28px;
    padding: 3px 6px 3px 8px;
    border-radius: var(--ui-radius-sm);
    background: var(--ui-surface-sub);
    border: 1px solid var(--ui-border-soft);
  }
  .footer-catalog-info {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    flex: 1;
    color: var(--ui-muted);
    font-size: 11px;
  }
  .footer-catalog-label {
    color: var(--vscode-foreground);
    font-weight: 500;
    flex-shrink: 0;
  }
  .footer-catalog-meta {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 10.5px;
    color: var(--ui-muted);
    opacity: 0.88;
  }
  .footer-catalog-btn {
    flex-shrink: 0;
  }
  .footer-catalog-icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .icon-spin {
    animation: ac-spin 0.85s linear infinite;
  }
  .footer {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .footer-link {
    flex: 1;
    height: 26px;
    background: var(--ui-surface-sub);
    color: var(--ui-muted);
    border: 1px solid var(--ui-border-soft);
    font-family: var(--vscode-editor-font-family, monospace);
    font-size: 11px;
  }
  .footer-link:hover {
    background: var(--ui-surface-hover);
    color: var(--vscode-foreground);
  }

  .modal-backdrop {
    position: fixed;
    inset: 0;
    z-index: 100;
    background: rgba(0, 0, 0, 0.55);
    backdrop-filter: blur(2px);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 12px;
  }
  .modal-dialog {
    display: flex;
    flex-direction: column;
    width: 100%;
    max-width: 420px;
    max-height: 86vh;
    background: var(--ui-surface-elevated);
    border: 1px solid var(--ui-border);
    border-radius: 8px;
    box-shadow: 0 10px 32px rgba(0, 0, 0, 0.45);
    overflow: hidden;
  }
  .modal-header {
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 10px 12px;
    border-bottom: 1px solid var(--ui-border-soft);
  }
  .modal-title { font-size: 13px; font-weight: 600; }
  .modal-body {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    padding: 8px 12px 12px;
  }
  .modal-footer {
    flex-shrink: 0;
    padding: 8px 12px;
    border-top: 1px solid var(--ui-border-soft);
    background: var(--ui-surface-sub);
  }

  .wt-tabs {
    flex-shrink: 0;
    display: flex;
    border-bottom: 1px solid var(--ui-border-soft);
    background: var(--ui-surface-sub);
  }
  .wt-tab {
    flex: 1;
    height: 30px;
    background: transparent;
    border: none;
    border-bottom: 2px solid transparent;
    border-radius: 0;
    color: var(--ui-muted);
    font-size: 12px;
    font-weight: 500;
  }
  .wt-tab:hover { background: var(--ui-surface-hover); color: var(--vscode-foreground); }
  .wt-tab.active {
    color: var(--vscode-foreground);
    border-bottom-color: var(--ui-accent);
    font-weight: 600;
  }

  .search-providers, .fetch-providers { display: flex; flex-direction: column; }
  .search-provider-card, .fetch-provider-card {
    border-bottom: 1px solid var(--ui-border-soft);
    padding: 8px 0;
  }
  .search-provider-card:last-of-type, .fetch-provider-card:last-of-type { border-bottom: none; }
  .search-provider-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .search-provider-info { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
  .search-provider-name { font-size: 12px; font-weight: 500; }
  .search-provider-hint { font-size: 10.5px; color: var(--ui-muted); }
  .search-provider-key {
    display: flex;
    flex-direction: column;
    gap: 5px;
    margin-top: 6px;
  }
  .wt-sub-input { font-size: 11.5px; }
  .search-options {
    margin-top: 8px;
    padding-top: 10px;
    border-top: 1px solid var(--ui-border-soft);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .check {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    font-size: 11.5px;
    cursor: pointer;
  }
  .search-max-results {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 11.5px;
    color: var(--ui-muted);
  }
  .wt-max-select { width: 64px; }
  .search-dialog-actions {
    display: flex;
    justify-content: flex-end;
    gap: 6px;
  }
  .fetch-provider-row {
    display: flex;
    align-items: center;
    gap: 6px;
    cursor: pointer;
  }
  .fetch-provider-hint {
    font-size: 10.5px;
    color: var(--ui-muted);
    padding-left: 20px;
    margin-top: 2px;
  }

  /* Toasts */
  .toast-container {
    position: fixed;
    bottom: 10px;
    left: 10px;
    right: 10px;
    z-index: 999;
    display: flex;
    flex-direction: column;
    gap: 6px;
    pointer-events: none;
  }
  .toast {
    pointer-events: auto;
    display: flex;
    align-items: flex-start;
    gap: 7px;
    padding: 8px 10px;
    border-radius: var(--ui-radius-md);
    font-size: 11.5px;
    line-height: 1.4;
    cursor: pointer;
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.35);
    animation: toast-in 160ms ease-out;
  }
  .toast-dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    margin-top: 5px;
    flex-shrink: 0;
  }
  .toast-text { flex: 1; word-break: break-word; }
  .toast-info {
    background: var(--vscode-inputValidation-infoBackground, #063b49);
    border: 1px solid var(--vscode-inputValidation-infoBorder, #007acc);
    color: var(--vscode-foreground);
  }
  .toast-info .toast-dot { background: var(--ui-focus); }
  .toast-warn {
    background: var(--vscode-inputValidation-warningBackground, #352a05);
    border: 1px solid var(--ui-warn);
    color: var(--vscode-foreground);
  }
  .toast-warn .toast-dot { background: var(--ui-warn); }
  .toast-error {
    background: var(--vscode-inputValidation-errorBackground, #5a1d1d);
    border: 1px solid var(--vscode-inputValidation-errorBorder, #be1100);
    color: var(--vscode-errorForeground, #f48771);
  }
  .toast-error .toast-dot { background: var(--ui-danger); }
  @keyframes toast-in {
    from { opacity: 0; transform: translateY(6px); }
    to { opacity: 1; transform: translateY(0); }
  }
`
