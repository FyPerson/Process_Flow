import { createContext } from 'react';

export interface EdgeCrossingViewState {
  enabled: boolean;
  crossingEdgeIds: ReadonlySet<string>;
}

export const DEFAULT_EDGE_CROSSING_STATE: EdgeCrossingViewState = {
  enabled: false,
  crossingEdgeIds: new Set<string>(),
};

/** 纯视图态：交叉线高亮状态，严禁写回受控 edges state（同 SystemStatusFilterContext 范式） */
export const EdgeCrossingContext = createContext<EdgeCrossingViewState>(DEFAULT_EDGE_CROSSING_STATE);

export interface EdgeActionsContextValue {
  /** 事务化提交拖拽后的最终偏移量（唯一实现路径，不向持久化 edge.data 注入回调，闭环 S0 复审 R4） */
  commitEdgeOffset: (edgeId: string, finalOffset: number) => void;
  /** 实时只读态判定，防止拖拽期间画布变为只读仍写入 */
  isReadOnly: () => boolean;
}

export const EdgeActionsContext = createContext<EdgeActionsContextValue | null>(null);
