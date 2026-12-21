import type { Node } from '@xyflow/react';
import type { FlowNodeData, NodeType, SystemStatus } from '../types/flow';
import type { UserPublic } from '../auth/api';
import { canEditNodeData } from '../auth/canEditNode';

export const SYSTEM_STATUS_OPTIONS = [
  { value: 'present', label: '系统里有' },
  { value: 'absent', label: '系统没有' },
  { value: 'trace', label: '只有痕迹' },
  { value: undefined, label: '未标注' },
] as const;

const gray = { backgroundColor: '#f1f5f9', borderColor: '#94a3b8', borderStyle: 'dashed' } as const;
export const SYSTEM_STATUS_COLORS = {
  present: { backgroundColor: '#dcfce7', borderColor: '#16a34a', borderStyle: 'solid' },
  absent: gray,
  trace: gray,
} as const;

export function validSystemStatus(value: unknown): SystemStatus | undefined {
  return value === 'present' || value === 'absent' || value === 'trace' ? value : undefined;
}

export function supportsSystemStatus(type: NodeType) {
  return type === 'process' || type === 'decision' || type === 'data' || type === 'subprocess';
}

// 按当前页的业务节点统计，折叠分组内的隐藏子节点也算。没有有效标注时不显示图例。
export function countSystemStatus(nodes: readonly Node<FlowNodeData>[]) {
  const counts = { present: 0, absent: 0, trace: 0, unmarked: 0 };
  for (const { data } of nodes) {
    if (!supportsSystemStatus(data.type) || data.is_deprecated === true) continue;
    counts[validSystemStatus(data.systemStatus) ?? 'unmarked']++;
  }
  return counts.present + counts.absent + counts.trace > 0 ? counts : null;
}

// 从 setNodes 的最新节点复核权限，只动现状字段。尤其不能把判断/数据节点原有的底色搬到另一个字段。
export function applySystemStatus(
  nodes: Node<FlowNodeData>[],
  id: string,
  status: SystemStatus | undefined,
  user: UserPublic | null,
  canvasWritable: boolean,
): Node<FlowNodeData>[] {
  const index = nodes.findIndex(n => n.id === id);
  const node = nodes[index];
  if (!node || !supportsSystemStatus(node.data.type) ||
      !canEditNodeData(node.data, user, canvasWritable) ||
      !SYSTEM_STATUS_OPTIONS.some(option => option.value === status) ||
      node.data.systemStatus === status) return nodes;

  const data = { ...node.data };
  if (status === undefined) delete data.systemStatus;
  else data.systemStatus = status;

  const next = nodes.slice();
  next[index] = { ...node, data };
  return next;
}
