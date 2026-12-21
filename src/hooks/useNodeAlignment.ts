import { useCallback, useLayoutEffect, useState, useRef } from 'react';
import { type Node, type Edge, useReactFlow } from '@xyflow/react';
import type { FlowNodeData } from '../types/flow';
import type { UserPublic } from '../auth/api';
import { canMoveTargets } from '../utils/layout';

type FlowNode = Node<FlowNodeData>;
type Alignment = 'left' | 'center' | 'right' | 'top' | 'middle' | 'bottom' | 'distribute-h' | 'distribute-v';

export interface UseNodeAlignmentProps {
  nodes: FlowNode[];
  edges: Edge[];
  setNodes: (payload: FlowNode[] | ((nodes: FlowNode[]) => FlowNode[])) => void;
  saveHistory: (nodes: FlowNode[], edges: Edge[], source?: 'explicit') => void;
  user: UserPublic | null;
  canvasWritable: boolean;
}

// 同一父分组内的坐标才可相互比较。选中分组时按整体移动，不重复对子节点对齐。
function alignmentSets(nodes: FlowNode[], type: Alignment, user: UserPublic | null, writable: boolean) {
  const excludedParents = new Set(nodes.filter((n) => n.type === 'group' &&
    (n.hidden || n.selected || n.data.collapsed === true)).map((n) => n.id));
  const byParent = new Map<string | undefined, FlowNode[]>();
  for (const node of nodes) {
    if (!node.selected || node.type === 'lane' || node.hidden ||
        (node.type === 'group' && node.data.collapsed === true) ||
        (node.parentId && excludedParents.has(node.parentId))) continue;
    const peers = byParent.get(node.parentId) ?? [];
    peers.push(node);
    byParent.set(node.parentId, peers);
  }

  const min = type.startsWith('distribute-') ? 3 : 2;
  const sets = [...byParent.values()].filter((peers) => peers.length >= min);
  return canMoveTargets(nodes, sets.flat(), user, writable) ? sets : [];
}

export function canAlignNodes(nodes: FlowNode[], user: UserPublic | null, canvasWritable: boolean) {
  return alignmentSets(nodes, 'left', user, canvasWritable).length > 0;
}

export function alignSelectedNodes(nodes: FlowNode[], type: Alignment, user: UserPublic | null, writable: boolean) {
  const sets = alignmentSets(nodes, type, user, writable);
  if (!sets.length) return nodes;

  const axis = ['left', 'center', 'right', 'distribute-h'].includes(type) ? 'x' : 'y';
  const dim = axis === 'x' ? 'width' : 'height';
  const index = axis === 'x' ? 0 : 1;
  const size = (n: FlowNode) => n.measured?.[dim] || n[dim] || Number(n.style?.[dim]) || 0;
  const positions = new Map<FlowNode, number>();
  const groups = new Map(nodes.filter(n => n.type === 'group').map(n => [n.id, n]));

  for (const peers of sets) {
    const parentId = peers[0].parentId;
    const parent = parentId && groups.get(parentId);
    if (parentId && !parent) continue;
    const limit = parent ? size(parent) : Infinity;
    // React Flow 会把超出父边界的子节点夹回组内，但不会改写保存坐标。
    // 同时考虑显式 extent 与父尺寸，按实际可放置范围算共同中心或等距间隔。
    const items = peers.map(node => {
      const extent = parent && Array.isArray(node.extent) ? node.extent : undefined;
      const length = size(node);
      const min = parent ? Math.max(0, extent?.[0][index] ?? 0) : -Infinity;
      const max = Math.min(limit, extent?.[1][index] ?? Infinity) - length;
      return { node, start: node.position[axis], length, min, max };
    });
    if (parent && items.some(n => n.length <= 0 || n.min > n.max)) continue;

    if (type === 'distribute-h' || type === 'distribute-v') {
      items.sort((a, b) => a.start - b.start);
      const first = items[0];
      const start = Math.min(first.max, Math.max(first.min, first.start));
      // 尽量保留首尾。若中间较宽的节点会越界，固定起点，统一缩小间距。
      let minGap = 0;
      let maxGap = Infinity;
      for (let i = 1; i < items.length; i++) {
        minGap = Math.max(minGap, (items[i].min - start) / i);
        maxGap = Math.min(maxGap, (items[i].max - start) / i);
      }
      if (maxGap <= 0 || minGap > maxGap) continue;
      const desired = (items[items.length - 1].start - start) / (items.length - 1);
      const interval = Math.min(maxGap, Math.max(minGap, desired));
      items.forEach(({ node }, i) => {
        const value = start + interval * i;
        if (Math.abs(node.position[axis] - value) > 0.1) positions.set(node, value);
      });
    } else {
      const anchor = type === 'left' || type === 'top' ? 0 : type === 'right' || type === 'bottom' ? 1 : 0.5;
      const min = Math.max(...items.map(n => n.min + n.length * anchor));
      const max = Math.min(...items.map(n => n.max + n.length * anchor));
      if (min > max) continue;
      const desired = anchor === 0 ? Math.min(...items.map(n => n.start))
        : anchor === 1 ? Math.max(...items.map(n => n.start + n.length))
        : items.reduce((sum, n) => sum + n.start + n.length / 2, 0) / items.length;
      const target = Math.min(max, Math.max(min, desired));
      for (const { node, length } of items) {
        const value = target - length * anchor;
        if (node.position[axis] !== value) positions.set(node, value);
      }
    }
  }

  if (!positions.size) return nodes;
  return nodes.map((node) => {
    const value = positions.get(node);
    return value === undefined ? node : { ...node, position: { ...node.position, [axis]: value } };
  });
}

export function useNodeAlignment({ nodes, edges, setNodes, saveHistory, user, canvasWritable }: UseNodeAlignmentProps) {
  const { getNodes } = useReactFlow<FlowNode, Edge>();
  const [request, mark] = useState<{before: FlowNode[]} | null>(null);
  const consumed = useRef(request);
  useLayoutEffect(() => {
    if (!request || consumed.current === request) return;
    consumed.current = request;
    if (nodes !== request.before) saveHistory(nodes, edges, 'explicit');
  }, [request, nodes, edges, saveHistory]);

  const alignNodes = useCallback((type: Alignment) => {
    if (!alignmentSets(getNodes(), type, user, canvasWritable).length) return;
    mark({before: nodes});
    setNodes(current => alignSelectedNodes(current, type, user, canvasWritable));
  }, [getNodes, nodes, setNodes, user, canvasWritable]);

  return { alignNodes };
}
