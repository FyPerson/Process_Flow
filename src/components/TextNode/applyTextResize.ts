import type { Node } from '@xyflow/react';
import type { UserPublic } from '../../auth/api';
import { canEditNodeData } from '../../auth/canEditNode';
import type { FlowNodeData } from '../../types/flow';

// React Flow 异步合并尺寸变更。写入时重新核对目标，不能用渲染控制柄时的权限快照。
export function applyTextResize<T extends Node>(
  nodes: T[],
  id: string,
  width: number,
  height: number,
  user: UserPublic | null,
  canvasWritable: boolean,
): T[] {
  const target = nodes.find((node) => node.id === id);
  if (!target || target.type !== 'text') return nodes;
  const data = target.data as Partial<FlowNodeData>;
  if (data.readOnly === true || data.__canEdit === false ||
      !canEditNodeData(data, user, canvasWritable)) return nodes;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return nodes;
  }
  if (width > 10000 || height > 10000) return nodes;
  return nodes.map((n) =>
    n.id === id ? { ...n, style: { ...n.style, width, height } } : n,
  );
}
