import type { Node } from '@xyflow/react';
import type { UserPublic } from '../../auth/api';
import { canEditNodeData } from '../../auth/canEditNode';
import type { FlowNodeData } from '../../types/flow';

export function canResizeText(data: Partial<FlowNodeData>, user: UserPublic | null, canvasWritable: boolean) {
  return data.readOnly !== true && data.__canEdit !== false && canEditNodeData(data, user, canvasWritable);
}

// 保存读取 style.width/height，不能只更新 measured。异步写回时复核最新节点。
// 目标、权限、尺寸不合法时保留原数组引用。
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
  if (!canResizeText(data, user, canvasWritable)) return nodes;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return nodes;
  }
  if (width > 10000 || height > 10000) return nodes;
  return nodes.map((n) =>
    n.id === id ? { ...n, style: { ...n.style, width, height } } : n,
  );
}
