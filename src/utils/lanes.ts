import type { Node, XYPosition } from '@xyflow/react';
import type { FlowNodeData } from '../types/flow';
import type { UserPublic } from '../auth/api';
import { withLaneRuntime } from '../hooks/laneRuntime';
import { getUniqueName } from './uniqueName';

type FlowNode = Node<FlowNodeData>;

/** 泳道专属极浅角色色板（高明度低饱和，避免与系统现状绿/红交叉线撞色，供面板与结构化生成共用） */
export const LANE_COLOR_PRESETS = [
  { label: '极浅冰蓝', value: '#f0f7ff' },
  { label: '极浅青雾', value: '#eefaf8' },
  { label: '极浅淡靛', value: '#f5f3ff' },
  { label: '极浅暖米', value: '#fefce8' },
  { label: '极浅杏橙', value: '#fff7ed' },
  { label: '极浅樱粉', value: '#fdf2f8' },
  { label: '冷雾灰', value: '#f1f5f9' },
  { label: '浅白灰（默认）', value: '#f8fafc' },
] as const;

const widthOf = (n: FlowNode) => n.measured?.width ?? n.width ?? (Number(n.style?.width) || 0);
const heightOf = (n: FlowNode) => n.measured?.height ?? n.height ?? (Number(n.style?.height) || 0);

const laneWidth = (n: FlowNode) => n.width ?? widthOf(n);
const laneHeight = (n: FlowNode) => n.height ?? heightOf(n);

// 与 React Flow 的 extent="parent" 约束一致。拖动父组后，定位和所属泳道应使用同一中心点。
export function absoluteCenter(node: FlowNode, nodes: readonly FlowNode[]): XYPosition {
  const parent = node.parentId ? nodes.find(n => n.id === node.parentId) : undefined;
  const w = node.type === 'lane' ? laneWidth(node) : widthOf(node);
  const h = node.type === 'lane' ? laneHeight(node) : heightOf(node);
  let { x, y } = node.position;
  if (parent) {
    if (node.extent === 'parent') {
      if (widthOf(parent)) x = Math.max(0, Math.min(x, widthOf(parent) - w));
      if (heightOf(parent)) y = Math.max(0, Math.min(y, heightOf(parent) - h));
    }
    x += parent.position.x;
    y += parent.position.y;
  }
  return { x: x + w / 2, y: y + h / 2 };
}

// 不存所属 ID。共边归右侧或下侧泳道，重叠按面积、ID 确定。
export function getLaneOf(node: FlowNode, nodes: readonly FlowNode[]): FlowNode | null {
  if (node.type === 'lane') return null;
  const { x, y } = absoluteCenter(node, nodes);
  let match: FlowNode | null = null;
  let smallest = Infinity;
  for (const lane of nodes) {
    if (lane.type !== 'lane' || lane.hidden) continue;
    const {x: left, y: top} = lane.position;
    const w = laneWidth(lane), h = laneHeight(lane);
    if (x < left || x >= left + w || y < top || y >= top + h) continue;
    const area = w * h;
    if (area < smallest || (area === smallest && match && lane.id < match.id)) {
      smallest = area;
      match = lane;
    }
  }
  return match;
}

// ID 在点击时分配一次。首列从可见画布左上方开始，其余列与最右侧泳道相接。
export function createLane(
  nodes: readonly FlowNode[], id: string, origin: XYPosition, user: UserPublic,
): FlowNode {
  const lanes = nodes.filter(n => n.type === 'lane' && !n.hidden);
  const right = (n: FlowNode) => n.position.x + laneWidth(n);
  const last = lanes.reduce<FlowNode | undefined>(
    (a, n) => !a || right(n) > right(a) ? n : a, undefined,
  );
  const name = getUniqueName('新泳道', nodes.map(n => n.data.name));
  return withLaneRuntime({
    id, type: 'lane',
    position: last ? { x: right(last), y: last.position.y } : origin,
    width: 300, height: last ? laneHeight(last) || 560 : 560,
    style: { background: '#f8fafc' },
    data: { id, name, type: 'lane', expandable: false, __localNew: true },
  }, user, true);
}
