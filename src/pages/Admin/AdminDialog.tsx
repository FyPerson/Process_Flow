import { useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useBackdropClickClose } from '../../components/useBackdropClickClose';
import { useModalFocusTrap } from '../../components/ui';

export interface AdminDialogProps {
  open: boolean;
  ariaLabel: string;
  canClose: boolean;
  onClose: () => void;
  children: ReactNode;
}

/**
 * 管理后台统一亮洁弹窗外壳：
 * - Portal 挂至 document.body，遵守 design-tokens.css 层叠上下文契约
 * - 复用 useModalFocusTrap（入栈、初始聚焦、Tab 焦点圈定、IME 保护的 Escape 关闭、关闭归还焦点）
 * - 复用 useBackdropClickClose（仅 mousedown + mouseup 同在遮罩且 canClose 为真时关闭）
 */
export function AdminDialog({
  open,
  ariaLabel,
  canClose,
  onClose,
  children,
}: AdminDialogProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  // 每次渲染都向 useBackdropClickClose 传入最新回调，canClose 始终读取最新 submitting 状态
  const backdropHandlers = useBackdropClickClose(() => {
    if (canClose) onClose();
  });

  useModalFocusTrap({
    active: open,
    containerRef: dialogRef,
    onEscape: () => {
      if (canClose) onClose();
    },
  });

  if (!open) return null;

  return createPortal(
    <div
      className="users-dialog-backdrop"
      onMouseDown={backdropHandlers.onMouseDown}
      onMouseUp={backdropHandlers.onMouseUp}
    >
      <div
        ref={dialogRef}
        className="users-dialog"
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        onClick={(e) => e.stopPropagation()}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
}
