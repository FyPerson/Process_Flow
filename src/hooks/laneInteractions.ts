import type { CSSProperties } from 'react';
import type { Node, NodeChange } from '@xyflow/react';
import type { UserPublic } from '../auth/api';
import { lanePaint } from './laneRuntime';
import { canEditNodeData } from '../auth/canEditNode';
import type { FlowNodeData } from '../types/flow';

type FlowNode = Node<FlowNodeData>;

/** 先放泳道，其次分组，最后放可能属于分组的节点。 */
export function renderOrder(node: FlowNode): number {
  return node.type === 'lane' ? 0 : node.type === 'group' ? 1 : 2;
}

/** React Flow 框选时会先在内部标记 selected，再调用 onNodesChange。
 * 丢弃变更会复用旧节点引用，内部选中标志可能残留。显式取消可让两处状态一致。
 */
export function clearBoxSelectedLanes(
  changes: NodeChange<FlowNode>[],
  nodes: FlowNode[],
): NodeChange<FlowNode>[] {
  const lanes = new Set(nodes.filter((n) => n.type === 'lane').map((n) => n.id));
  return changes.map((c) =>
    c.type === 'select' && c.selected && lanes.has(c.id) ? { ...c, selected: false } : c,
  );
}

/** 标题及详情面板只写名称和底色。必须在 setNodes 更新函数内传入最新节点。 */
export function updateLane(
  nodes: FlowNode[],
  id: string,
  data: Partial<FlowNodeData>,
  style: CSSProperties | undefined,
  user: UserPublic | null,
  canvasWritable: boolean,
): FlowNode[] {
  const node = nodes.find((n) => n.id === id);
  if (node?.type !== 'lane' || !canEditNodeData(node.data, user, canvasWritable)) return nodes;
  const name = data.name;
  const hasPaint = style && Object.prototype.hasOwnProperty.call(style, 'background');
  // 恢复默认要显式覆盖原有底色，不能用缺失值导致旧色重新出现。
  const background = hasPaint ? style.background ?? '#f8fafc' : undefined;
  if (name !== undefined && (typeof name !== 'string' || name.length > 200)) return nodes;
  if (background !== undefined && !lanePaint(background)) return nodes;

  const rename = name !== undefined && name !== node.data.name;
  const recolor = background !== undefined && background !== node.style?.background;
  if (!rename && !recolor) return nodes;
  return nodes.map((n) => n !== node ? n : {
    ...n,
    data: rename ? { ...n.data, name } : n.data,
    style: recolor ? { ...n.style, background } : n.style,
  });
}

// 只在受控状态真正提交后保存一份快照。新增、移除和位置拖动已有各自的历史入口。
export function hasCommittedEdit(previous: FlowNode[], current: FlowNode[], editId: string | null) {
  if (previous === current || editId === null) return false;
  const old = previous.find(n => n.id === editId);
  const n = current.find(n => n.id === editId);
  if (!old || !n || old === n || old.type !== n.type) return false;
  if (n.type !== 'lane') return n.data.systemStatus !== old.data.systemStatus;
  return n.data.name !== old.data.name || n.style?.background !== old.style?.background ||
    (n.resizing === false && (old.resizing === true || n.width !== old.width || n.height !== old.height));
}
