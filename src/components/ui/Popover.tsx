import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { computePopoverPosition, type PopoverCoordinates } from './popoverPosition';
import './ui.css';

const POPOVER_OPEN_EVENT = 'bf-ui-popover-open';

export function broadcastPopoverOpen(group: string, id: string): void {
  window.dispatchEvent(new CustomEvent(POPOVER_OPEN_EVENT, { detail: { group, id } }));
}

export interface PopoverProps {
  open: boolean;
  onOpenChange: (next: boolean) => void;
  trigger: ReactNode;
  children: ReactNode;
  align?: 'start' | 'end';
  offset?: number;
  /** 互斥分组名（R9：同组顶栏下拉同一时刻只开一个）；传 null 关闭互斥 */
  group?: string | null;
  className?: string;
  contentClassName?: string;
}

/**
 * 通用 click 触发 Portal Popover（满足 S0 R3 + R9）：
 * - 浮层挂 document.body（z-index: --z-popover 1100），不被顶栏层叠上下文困住
 * - 外部 mousedown 同时排除 trigger 与浮层 DOM
 * - Escape 关闭并把焦点交回 trigger 内可聚焦元素
 * - window blur 且聚焦到 <iframe> 时自动关闭（覆盖 9 个系统示例页）
 * - 同组互斥关闭
 */
export function Popover({
  open,
  onOpenChange,
  trigger,
  children,
  align = 'start',
  offset = 6,
  group = 'topbar',
  className,
  contentClassName,
}: PopoverProps) {
  const id = useId();
  const triggerRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [coords, setCoords] = useState<PopoverCoordinates>({ top: -9999, left: -9999 });

  const updatePosition = useCallback(() => {
    const t = triggerRef.current;
    const c = contentRef.current;
    if (!t || !c) return;
    const tr = t.getBoundingClientRect();
    const cr = c.getBoundingClientRect();
    setCoords(
      computePopoverPosition({
        trigger: tr,
        popoverWidth: cr.width || 240,
        popoverHeight: cr.height || 200,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        align,
        offset,
      }),
    );
  }, [align, offset]);

  // 广播同组互斥
  useEffect(() => {
    if (!open || !group) return;
    broadcastPopoverOpen(group, id);
  }, [open, group, id]);

  useEffect(() => {
    if (!group) return;
    const onOtherOpen = (e: Event) => {
      const detail = (e as CustomEvent<{ group: string; id: string }>).detail;
      if (detail && detail.group === group && detail.id !== id) {
        onOpenChange(false);
      }
    };
    window.addEventListener(POPOVER_OPEN_EVENT, onOtherOpen);
    return () => window.removeEventListener(POPOVER_OPEN_EVENT, onOtherOpen);
  }, [group, id, onOpenChange]);

  // 定位 + 监听窗口变化
  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
    window.addEventListener('resize', updatePosition);
    window.addEventListener('scroll', updatePosition, true);
    return () => {
      window.removeEventListener('resize', updatePosition);
      window.removeEventListener('scroll', updatePosition, true);
    };
  }, [open, updatePosition]);

  // 外部点击 + Escape + iframe 失焦关闭（R9）
  useEffect(() => {
    if (!open) return;

    const onMouseDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target)) return;
      if (contentRef.current?.contains(target)) return;
      onOpenChange(false);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onOpenChange(false);
        const focusable = triggerRef.current?.querySelector<HTMLElement>(
          'button, [href], input, [tabindex]:not([tabindex="-1"])',
        );
        focusable?.focus();
      }
    };

    const onWindowBlur = () => {
      // 点击 9 个系统示例页 iframe 或切离浏览器标签页时收起下拉
      onOpenChange(false);
    };

    window.addEventListener('mousedown', onMouseDown, true);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('blur', onWindowBlur);
    return () => {
      window.removeEventListener('mousedown', onMouseDown, true);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('blur', onWindowBlur);
    };
  }, [open, onOpenChange]);

  return (
    <div ref={triggerRef} className={className} style={{ display: 'inline-flex', alignItems: 'center' }}>
      {trigger}
      {open &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={contentRef}
            className={contentClassName ? `ui-popover-portal ${contentClassName}` : 'ui-popover-portal'}
            style={{ top: coords.top, left: coords.left }}
          >
            {children}
          </div>,
          document.body,
        )}
    </div>
  );
}
