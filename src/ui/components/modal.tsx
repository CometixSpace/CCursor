import { IconClose } from './icons'

/**
 * 通用 Modal 组件 — Flex 固定头尾 + 内部可滚动 body，避免窄矮视口溢出遮挡底部按钮
 */
export function Modal({
  showExpr,
  closeExpr,
  title,
  headerExtra,
  footer,
  children,
}: {
  showExpr: string
  closeExpr?: string
  title: string
  headerExtra?: any
  footer?: any
  children: any
}) {
  const onClose = closeExpr || `${showExpr} = false`
  return (
    <div class="modal-backdrop" x-show={showExpr} x-cloak {...{ 'x-on:click.self': onClose }}>
      <div class="modal-dialog" role="dialog" aria-modal="true">
        <div class="modal-header">
          <span class="modal-title">{title}</span>
          <button type="button" class="icon-btn" title="Close (Esc)" x-on:click={onClose}>
            <IconClose size={14} />
          </button>
        </div>
        {headerExtra}
        <div class="modal-body">
          {children}
        </div>
        {footer && (
          <div class="modal-footer">
            {footer}
          </div>
        )}
      </div>
    </div>
  )
}
