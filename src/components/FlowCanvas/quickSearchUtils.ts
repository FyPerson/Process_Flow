import type { Node } from '@xyflow/react';
import type { FlowNodeData } from '../../types/flow';

export interface QuickSearchItem {
  id: string;
  title: string;
  typeLabel: string;
  description: string;
  parentTitle?: string;
}

const NODE_TYPE_LABELS: Record<string, string> = {
  lane: '泳道',
  group: '分组',
  text: '文本框',
  process: '流程',
  decision: '判断',
  data: '审批',
  terminator: '起止',
  subprocess: '子流程',
};

export function getNodeTypeLabel(node: Node<FlowNodeData>): string {
  if (node.type === 'lane') return NODE_TYPE_LABELS.lane;
  if (node.type === 'group') return NODE_TYPE_LABELS.group;
  if (node.type === 'text') return NODE_TYPE_LABELS.text;
  const subType = node.data?.type;
  if (subType && NODE_TYPE_LABELS[subType]) return NODE_TYPE_LABELS[subType];
  return '节点';
}

export function getNodeSearchTitle(node: Node<FlowNodeData>): string {
  const data = node.data as (FlowNodeData & { label?: string }) | undefined;
  const raw = data?.name || data?.label || node.id;
  return String(raw).trim() || node.id;
}

export function filterCanvasNodes(
  nodes: Node<FlowNodeData>[],
  query: string,
): QuickSearchItem[] {
  const normalized = query.trim().toLowerCase();
  const byId = new Map<string, Node<FlowNodeData>>();
  for (const n of nodes) byId.set(n.id, n);

  const items: QuickSearchItem[] = [];
  for (const node of nodes) {
    const data = node.data as (FlowNodeData & { label?: string }) | undefined;
    const rawName = typeof data?.name === 'string' ? data.name.trim() : '';
    const rawLabel = typeof data?.label === 'string' ? data.label.trim() : '';
    const title = getNodeSearchTitle(node);
    const typeLabel = getNodeTypeLabel(node);
    const description = typeof node.data?.description === 'string' ? node.data.description : '';
    const parentNode = node.parentId ? byId.get(node.parentId) : undefined;
    const parentTitle = parentNode ? getNodeSearchTitle(parentNode) : undefined;
    const laneName = typeof node.data?.lane === 'string' ? node.data.lane : '';

    if (normalized) {
      // R5：展示标题保持优先级，检索文本同时纳入独立的 name 与 label，避免同存不同值时漏搜
      const haystack = `${title}\n${rawName}\n${rawLabel}\n${description}\n${typeLabel}\n${parentTitle ?? ''}\n${laneName}`.toLowerCase();
      if (!haystack.includes(normalized)) continue;
    }

    items.push({
      id: node.id,
      title,
      typeLabel,
      description,
      parentTitle,
    });
  }

  return items;
}

function toFiniteNumber(val: unknown): number | undefined {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string') {
    const parsed = parseFloat(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

/**
 * 递归累加 parentId 父节点偏移，计算节点在画布坐标系下的绝对中心点。
 * 含 visited 防环保护，避免脏数据死循环。
 */
export function computeAbsoluteNodeCenter(
  node: Node<FlowNodeData>,
  allNodes: Node<FlowNodeData>[],
): { x: number; y: number } {
  const byId = new Map<string, Node<FlowNodeData>>();
  for (const n of allNodes) byId.set(n.id, n);

  let absX = node.position.x;
  let absY = node.position.y;
  let parentId = node.parentId;
  const visited = new Set<string>([node.id]);

  while (parentId && !visited.has(parentId)) {
    visited.add(parentId);
    const parent = byId.get(parentId);
    if (!parent) break;
    absX += parent.position.x;
    absY += parent.position.y;
    parentId = parent.parentId;
  }

  const width =
    toFiniteNumber(node.measured?.width) ??
    toFiniteNumber(node.style?.width) ??
    toFiniteNumber(node.width) ??
    150;
  const height =
    toFiniteNumber(node.measured?.height) ??
    toFiniteNumber(node.style?.height) ??
    toFiniteNumber(node.height) ??
    50;

  return {
    x: absX + width / 2,
    y: absY + height / 2,
  };
}

/**
 * S0 R5：右侧详情面板打开（覆盖式）时，计算 setCenter 目标点。
 * setCenter(cx, cy, zoom) 会把 cx 对准整个画布容器中心 W/2；
 * 为使节点视觉落在左侧可见区中心 (W - panelWidth)/2 = W/2 - panelWidth/2，
 * 需令 (nodeCenter.x - cx) * targetZoom = -panelWidth / 2 → cx = nodeCenter.x + panelWidth / 2 / targetZoom。
 */
export function computeCompensatedCenter(params: {
  nodeCenter: { x: number; y: number };
  targetZoom: number;
  panelVisible: boolean;
  panelWidth: number;
}): { x: number; y: number } {
  const { nodeCenter, targetZoom, panelVisible, panelWidth } = params;
  if (!panelVisible || !Number.isFinite(panelWidth) || panelWidth <= 0 || targetZoom <= 0) {
    return { x: nodeCenter.x, y: nodeCenter.y };
  }
  return {
    x: nodeCenter.x + panelWidth / 2 / targetZoom,
    y: nodeCenter.y,
  };
}

/**
 * S0 R2：Ctrl+F / Cmd+F 快速搜索快捷键拦截判定纯函数。
 * - defaultPrevented / isComposing / 存在打开的模态弹窗（aria-modal="true"）时放行不拦截
 * - 焦点在其他输入控件内时放行；焦点已在搜索框自身时允许拦截（重新全选）
 */
export function shouldInterceptQuickSearchShortcut(params: {
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  key: string;
  defaultPrevented: boolean;
  isComposing: boolean;
  hasOpenModal: boolean;
  isInOtherEditableTarget: boolean;
}): boolean {
  if (!(params.ctrlKey || params.metaKey) || params.altKey) return false;
  if (params.key.toLowerCase() !== 'f') return false;
  if (params.defaultPrevented || params.isComposing) return false;
  if (params.hasOpenModal) return false;
  if (params.isInOtherEditableTarget) return false;
  return true;
}
