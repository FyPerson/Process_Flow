import { createContext } from 'react';
import type { SystemStatusFilter } from '../../utils/systemStatus';

// 纯视图态系统现状筛选上下文（与 AnnotationBadgeContext 同模式）：
// 不把筛选类注入 React Flow 的 nodes/edges props，彻底避免 useReactFlow().getNodes()/setNodes()
// 把临时视图类名回写进受控节点状态或撤销历史（R1 根治）。
export const SystemStatusFilterContext = createContext<SystemStatusFilter | null>(null);
