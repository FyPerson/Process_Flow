// 分组成员关系的纯函数（从 useFlowOperations.ts 抽出，便于脱离 React 单测）
//
// S0（方案 §4.4「加入分组」行 / R8）：
// 缺陷 #2 修好后，加载出来的文本框运行时 type 是 'text'（此前被映射成 'custom'）。
// 「加入分组」原来只认 type === 'custom'，放宽到 custom + text，与新建分组入口（本来就不排除文本框）一致。
//
// 注意（如实说明）：useFlowOperations.onAddToGroup 当前没有界面调用方
// （FlowCanvas/index.tsx 解构 props 时没有取用它，属于无调用方的死路径）。
// 本次放宽只为与 onCreateGroup 的目标集合保持一致，并为 S4 预留；
// 用户今天能把文本框放进分组的真正入口是「新建分组」（pickNodesForNewGroup，行为不变）。
//
// 关键不变量（方案 §6「文本框入组」回归）：权限检查与实际更新使用**同一目标集合**。

import type { Node } from '@xyflow/react';
import type { FlowNodeData } from '../types/flow';
import type { UserPublic } from '../auth/api';
import { canEditNodeData } from '../auth/canEditNode';

/** 可被加入分组的运行时节点类型（S0：custom + text；泳道 lane 在 S3 起不在此列） */
const GROUPABLE_RUNTIME_TYPES: ReadonlySet<string> = new Set(['custom', 'text']);

export function isGroupableNode(node: Pick<Node<FlowNodeData>, 'type'>): boolean {
  return GROUPABLE_RUNTIME_TYPES.has(node.type ?? '');
}

/** 新建分组：取「选中、非分组、无父」的节点（文本框不排除，现状不变） */
export function pickNodesForNewGroup(nodes: Node<FlowNodeData>[]): Node<FlowNodeData>[] {
  return nodes.filter((n) => n.selected && n.type !== 'group' && !n.parentId);
}

/**
 * 把 nodeIds 对应的节点加入 groupId 分组。
 *
 * 返回新的节点数组；权限不满足（任一方不可编辑）返回 null（调用方什么都不做）。
 * 三方权限 gate（P3D-2 step 3 codex 六审 high1 + 七审 H1）：
 *  - 目标分组必须可编辑
 *  - 每个目标节点必须可编辑
 *  - 每个旧父分组（目标节点原来所在、且不是目标分组）必须可编辑，找不到旧父 fail-closed
 */
export function planAddToGroup(
  nodes: Node<FlowNodeData>[],
  nodeIds: string[],
  groupId: string,
  user: UserPublic | null,
  canvasWritable: boolean,
): Node<FlowNodeData>[] | null {
  const groupNode = nodes.find((n) => n.id === groupId);
  if (!groupNode) return null;

  if (!canEditNodeData(groupNode.data, user, canvasWritable)) return null;

  // 同一目标集合：权限检查和实际更新都用它
  const targetNodes = nodes.filter((n) => nodeIds.includes(n.id) && isGroupableNode(n));
  const targetIdSet = new Set(targetNodes.map((n) => n.id));

  const hasUneditable = targetNodes.some(
    (n) => !canEditNodeData(n.data, user, canvasWritable),
  );
  if (hasUneditable) return null;

  // 七审 H1：旧父分组三方权限
  const oldParentIds = new Set(
    targetNodes.map((n) => n.parentId).filter((p): p is string => !!p && p !== groupId),
  );
  for (const oldParentId of oldParentIds) {
    const oldParent = nodes.find((n) => n.id === oldParentId);
    // 旧父在 nodes 中找不到 → fail-closed（不应发生，但兜底）
    if (!oldParent) return null;
    if (!canEditNodeData(oldParent.data, user, canvasWritable)) return null;
  }

  return nodes.map((node) => {
    if (targetIdSet.has(node.id)) {
      return {
        ...node,
        parentId: groupId,
        extent: undefined, // 不设置 extent，由动态计算接管
        position: {
          x: node.position.x - groupNode.position.x,
          y: node.position.y - groupNode.position.y,
        },
      };
    }
    return node;
  });
}
