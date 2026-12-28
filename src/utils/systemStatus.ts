import type { Node } from '@xyflow/react';
import type { FlowNodeData, NodeType, SystemStatus } from '../types/flow';
import type { UserPublic } from '../auth/api';
import { canEditNodeData } from '../auth/canEditNode';

export type SystemStatusFilter = SystemStatus | 'unmarked';

export interface SystemStatusCounts {
  present: number;
  absent: number;
  trace: number;
  unmarked: number;
}

export interface BatchSystemStatusResult {
  nodes: Node<FlowNodeData>[];
  eligibleCount: number;
  updatedCount: number;
  skippedCount: number;
}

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

export function supportsSystemStatus(type: NodeType | string): boolean {
  return type === 'process' || type === 'decision' || type === 'data' || type === 'subprocess';
}

export function getSystemStatusLabel(status: SystemStatus | undefined): string {
  const found = SYSTEM_STATUS_OPTIONS.find((opt) => opt.value === status);
  return found ? found.label : '未标注';
}

// 通用统计：按存储节点或 FlowNodeData 数组统计四类业务节点数量；无任何有效标注时返回 null
export function countStorageSystemStatus(
  items: readonly { type: string; is_deprecated?: boolean; systemStatus?: unknown }[],
): SystemStatusCounts | null {
  const counts: SystemStatusCounts = { present: 0, absent: 0, trace: 0, unmarked: 0 };
  for (const item of items) {
    if (!supportsSystemStatus(item.type) || item.is_deprecated === true) continue;
    counts[validSystemStatus(item.systemStatus) ?? 'unmarked']++;
  }
  return counts.present + counts.absent + counts.trace > 0 ? counts : null;
}

// 按当前页的业务节点统计，折叠分组内的隐藏子节点也算。没有有效标注时不显示图例。
export function countSystemStatus(nodes: readonly Node<FlowNodeData>[]): SystemStatusCounts | null {
  const counts: SystemStatusCounts = { present: 0, absent: 0, trace: 0, unmarked: 0 };
  for (const { data } of nodes) {
    if (!supportsSystemStatus(data.type) || data.is_deprecated === true) continue;
    counts[validSystemStatus(data.systemStatus) ?? 'unmarked']++;
  }
  return counts.present + counts.absent + counts.trace > 0 ? counts : null;
}

// 判断单个节点 data 是否匹配当前系统现状筛选条件（仅在未废弃的业务节点中匹配）
export function matchesSystemStatusFilterData(
  data: Pick<FlowNodeData, 'type' | 'is_deprecated' | 'systemStatus'> | undefined | null,
  filter: SystemStatusFilter,
): boolean {
  if (!data || !supportsSystemStatus(data.type) || data.is_deprecated === true) return false;
  return (validSystemStatus(data.systemStatus) ?? 'unmarked') === filter;
}

// 判断单个节点是否匹配当前系统现状筛选条件（仅在未废弃的业务节点中匹配）
export function matchesSystemStatusFilter(
  node: Node<FlowNodeData>,
  filter: SystemStatusFilter,
): boolean {
  return matchesSystemStatusFilterData(node.data, filter);
}

// 多选批量标注资格判定：已选中 + 未隐藏 + 支持系统现状 + 未废弃 + 当前用户可编辑
function isBatchSystemStatusEligible(
  node: Node<FlowNodeData>,
  user: UserPublic | null,
  canvasWritable: boolean,
): boolean {
  return (
    Boolean(node.selected) &&
    !node.hidden &&
    supportsSystemStatus(node.data.type) &&
    node.data.is_deprecated !== true &&
    canEditNodeData(node.data, user, canvasWritable)
  );
}

export function getBatchSystemStatusEligibleNodes(
  nodes: readonly Node<FlowNodeData>[],
  user: UserPublic | null,
  canvasWritable: boolean,
): Node<FlowNodeData>[] {
  return nodes.filter((node) => isBatchSystemStatusEligible(node, user, canvasWritable));
}

// 仅在多选（≥2 个可见选中节点）且至少包含 1 个可编辑业务节点时展示批量标注入口
export function canBatchSetSystemStatus(
  nodes: readonly Node<FlowNodeData>[],
  user: UserPublic | null,
  canvasWritable: boolean,
): boolean {
  if (!canvasWritable) return false;
  let selectedCount = 0;
  let eligibleCount = 0;
  for (const node of nodes) {
    if (!node.selected || node.hidden) continue;
    selectedCount++;
    if (isBatchSystemStatusEligible(node, user, canvasWritable)) {
      eligibleCount++;
    }
  }
  return selectedCount >= 2 && eligibleCount >= 1;
}

// 批量设置/清除选中节点的系统现状：跳过无权限/废弃/非业务节点，仅在有实际变更时返回新数组
export function applyBatchSystemStatus(
  nodes: Node<FlowNodeData>[],
  status: SystemStatus | undefined,
  user: UserPublic | null,
  canvasWritable: boolean,
): BatchSystemStatusResult {
  if (!SYSTEM_STATUS_OPTIONS.some((option) => option.value === status)) {
    return { nodes, eligibleCount: 0, updatedCount: 0, skippedCount: 0 };
  }

  let eligibleCount = 0;
  let updatedCount = 0;
  let skippedCount = 0;
  let next: Node<FlowNodeData>[] | null = null;

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (!node.selected || node.hidden) continue;

    if (!isBatchSystemStatusEligible(node, user, canvasWritable)) {
      skippedCount++;
      continue;
    }

    eligibleCount++;
    if (node.data.systemStatus === status) continue;

    if (!next) next = nodes.slice();
    const data = { ...node.data };
    if (status === undefined) delete data.systemStatus;
    else data.systemStatus = status;
    next[i] = { ...node, data };
    updatedCount++;
  }

  return {
    nodes: next ?? nodes,
    eligibleCount,
    updatedCount,
    skippedCount,
  };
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
