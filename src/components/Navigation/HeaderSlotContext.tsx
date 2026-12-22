import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from 'react';

export interface HeaderSlotContextValue {
  centerEl: HTMLDivElement | null;
  rightEl: HTMLDivElement | null;
  setCenterEl: (el: HTMLDivElement | null) => void;
  setRightEl: (el: HTMLDivElement | null) => void;
}

const noop = () => undefined;

const DEFAULT_VALUE: HeaderSlotContextValue = {
  centerEl: null,
  rightEl: null,
  setCenterEl: noop,
  setRightEl: noop,
};

const HeaderSlotContext = createContext<HeaderSlotContextValue>(DEFAULT_VALUE);

/**
 * 顶栏动态插槽 Context（S0 R8）：
 * - 挂在 AppShell 内（包裹 Navigation 与 <main>，不进入 /draft）
 * - Navigation 经稳定 callback ref 同步中段/右段槽位 DOM（含卸载置 null）
 * - BusinessFlowVisualization 经 createPortal 投射 CanvasSwitcher / OtherEditorsBadge / SaveStatus，
 *   确保 saveDisabled / dirty / conflict 等状态与 BFV 同次 render 同步更新、零帧滞后
 */
export function HeaderSlotProvider({ children }: { children: ReactNode }) {
  const [centerEl, setCenterElState] = useState<HTMLDivElement | null>(null);
  const [rightEl, setRightElState] = useState<HTMLDivElement | null>(null);

  const setCenterEl = useCallback((el: HTMLDivElement | null) => {
    setCenterElState((prev) => (prev === el ? prev : el));
  }, []);

  const setRightEl = useCallback((el: HTMLDivElement | null) => {
    setRightElState((prev) => (prev === el ? prev : el));
  }, []);

  const value = useMemo(
    () => ({ centerEl, rightEl, setCenterEl, setRightEl }),
    [centerEl, rightEl, setCenterEl, setRightEl],
  );

  return <HeaderSlotContext.Provider value={value}>{children}</HeaderSlotContext.Provider>;
}

/** 读取顶栏插槽；未包裹 HeaderSlotProvider 时安全降级返回 null 槽位不抛错 */
export function useHeaderSlots(): HeaderSlotContextValue {
  return useContext(HeaderSlotContext);
}
