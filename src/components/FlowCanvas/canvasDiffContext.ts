import { createContext } from 'react';

export type NodeDiffBadgeKind = 'added' | 'modified';

export const EMPTY_DIFF_OVERLAY: ReadonlyMap<string, NodeDiffBadgeKind> = new Map();

/** 纯视图态：JSON Diff 节点叠加高亮（绝不写回受控 nodes state，PNG 导出期隐藏） */
export const CanvasDiffOverlayContext = createContext<ReadonlyMap<string, NodeDiffBadgeKind>>(EMPTY_DIFF_OVERLAY);
