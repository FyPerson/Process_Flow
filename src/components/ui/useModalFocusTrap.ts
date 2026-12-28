import { useEffect, useId, useRef, type RefObject } from 'react';
import { isTopModal, pushModal, removeModal } from './modalStack';

const FOCUSABLE_SELECTOR =
  'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

export interface UseModalFocusTrapOptions {
  active: boolean;
  containerRef: RefObject<HTMLElement | null>;
  initialFocusRef?: RefObject<HTMLElement | null>;
  /** 仅在允许 Escape 关闭的普通弹窗中传入；关键显式选择弹窗可留空 */
  onEscape?: () => void;
}

/**
 * 统一模态弹窗焦点与叠层键盘管理（P4 末尾审 R1 + R2）：
 * - 打开时入活动弹窗栈、记录原焦点并聚焦安全目标按钮
 * - 仅栈顶活动弹窗处理 Tab 焦点循环与 IME 保护的 Escape 关闭
 * - 关闭或卸载时退栈并在原焦点元素仍挂载时恢复焦点
 */
export function useModalFocusTrap({
  active,
  containerRef,
  initialFocusRef,
  onEscape,
}: UseModalFocusTrapOptions): void {
  const modalId = useId();
  const onEscapeRef = useRef(onEscape);

  useEffect(() => {
    onEscapeRef.current = onEscape;
  }, [onEscape]);

  useEffect(() => {
    if (!active) return;

    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    pushModal(modalId);

    const focusTimer = requestAnimationFrame(() => {
      if (!isTopModal(modalId)) return;
      const preferred = initialFocusRef?.current;
      if (preferred && !preferred.hasAttribute('disabled')) {
        preferred.focus();
        return;
      }
      const first = containerRef.current?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
      first?.focus();
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if (!isTopModal(modalId)) return;
      if (e.isComposing || e.keyCode === 229) return;

      if (e.key === 'Escape' && onEscapeRef.current) {
        e.preventDefault();
        e.stopPropagation();
        onEscapeRef.current();
        return;
      }

      if (e.key === 'Tab' && containerRef.current) {
        const focusables = Array.from(
          containerRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const current = document.activeElement;
        if (e.shiftKey) {
          if (current === first || !containerRef.current.contains(current)) {
            e.preventDefault();
            last.focus();
          }
        } else if (current === last || !containerRef.current.contains(current)) {
          e.preventDefault();
          first.focus();
        }
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      cancelAnimationFrame(focusTimer);
      window.removeEventListener('keydown', onKeyDown);
      removeModal(modalId);
      if (previousFocus && previousFocus.isConnected) {
        previousFocus.focus();
      }
    };
  }, [active, modalId, containerRef, initialFocusRef]);
}
