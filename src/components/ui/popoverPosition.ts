export interface RectLike {
  top: number;
  left: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface PopoverPositionOptions {
  trigger: RectLike;
  popoverWidth: number;
  popoverHeight: number;
  viewportWidth: number;
  viewportHeight: number;
  align?: 'start' | 'end';
  offset?: number;
  margin?: number;
}

export interface PopoverCoordinates {
  top: number;
  left: number;
}

/**
 * 纯函数：基于触发元素客户区矩形与视口尺寸计算 fixed 定位坐标，
 * 自动防止右侧/左侧/底部溢出视口。
 */
export function computePopoverPosition({
  trigger,
  popoverWidth,
  popoverHeight,
  viewportWidth,
  viewportHeight,
  align = 'start',
  offset = 6,
  margin = 8,
}: PopoverPositionOptions): PopoverCoordinates {
  const rawLeft = align === 'end' ? trigger.right - popoverWidth : trigger.left;
  const maxLeft = Math.max(margin, viewportWidth - popoverWidth - margin);
  const left = Math.min(Math.max(margin, rawLeft), maxLeft);

  const belowTop = trigger.bottom + offset;
  const fitsBelow = belowTop + popoverHeight <= viewportHeight - margin;
  const aboveTop = trigger.top - popoverHeight - offset;
  const top = fitsBelow
    ? belowTop
    : aboveTop >= margin
      ? aboveTop
      : Math.max(margin, viewportHeight - popoverHeight - margin);

  return { top: Math.round(top), left: Math.round(left) };
}
