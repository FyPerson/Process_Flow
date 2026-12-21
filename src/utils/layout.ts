import dagre from 'dagre';
import { Position, type Edge, type Node } from '@xyflow/react';
import type { UserPublic } from '../auth/api';
import { canEditNodeData } from '../auth/canEditNode';
import type { FlowNodeData } from '../types/flow';

type FlowNode = Node<FlowNodeData>;

// 分组移动时也会带动子节点。混合作者的分组不能借自动布局或对齐移动他人节点。
export function canMoveTargets(
  nodes: FlowNode[],
  targets: FlowNode[],
  user: UserPublic | null,
  canvasWritable: boolean,
): boolean {
  const editable = (n: FlowNode) => canEditNodeData(n.data, user, canvasWritable);
  if (!targets.length || !targets.every(editable)) return false;
  const groups = new Set(targets.filter((n) => n.type === 'group').map((n) => n.id));
  return nodes.every((n) => !n.parentId || !groups.has(n.parentId) || editable(n));
}

// 只给可见顶层节点计算绝对坐标，展开的分组按整体移动，子节点保持相对坐标。
function isLayoutTarget(node: Node): boolean {
  return node.type !== 'lane' && !node.parentId && !node.hidden &&
    !(node.type === 'group' && node.data.collapsed === true);
}

export function canLayoutNodes(nodes: FlowNode[], user: UserPublic | null, canvasWritable: boolean) {
  return canMoveTargets(nodes, nodes.filter(isLayoutTarget), user, canvasWritable);
}

export function getLayoutedNodes<T extends Node>(nodes: T[], edges: Edge[], direction = 'TB'): T[] {
  const targets = nodes.filter(isLayoutTarget);
  if (!targets.length) return nodes;

  // Graph 保存节点和边，每次重建以免切换页签后仍受上一张图影响。
  const graph = new dagre.graphlib.Graph();
  graph.setDefaultEdgeLabel(() => ({}));
  graph.setGraph({ rankdir: direction });
  const ids = new Set(targets.map((node) => node.id));
  for (const node of targets) {
    const width = node.measured?.width || node.width || Number(node.style?.width) || 150;
    const height = node.measured?.height || node.height || Number(node.style?.height) || 50;
    graph.setNode(node.id, { width, height });
  }
  for (const edge of edges) {
    if (ids.has(edge.source) && ids.has(edge.target)) graph.setEdge(edge.source, edge.target);
  }
  dagre.layout(graph);

  const horizontal = direction === 'LR';
  const targetPosition = horizontal ? Position.Left : Position.Top;
  const sourcePosition = horizontal ? Position.Right : Position.Bottom;
  let changed = false;
  const next = nodes.map((node) => {
    if (!ids.has(node.id)) return node;
    const { x, y, width, height } = graph.node(node.id);
    const position = { x: x - width / 2, y: y - height / 2 };
    if (node.position.x === position.x && node.position.y === position.y &&
        node.targetPosition === targetPosition && node.sourcePosition === sourcePosition) return node;
    changed = true;
    return { ...node, targetPosition, sourcePosition, position };
  });
  return changed ? next : nodes;
}
