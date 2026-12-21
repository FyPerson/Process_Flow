import type { Node } from '@xyflow/react';
import type { UserPublic } from '../auth/api';
import { canEditNodeData } from '../auth/canEditNode';
import type { StorageNode } from './convertNodesToStorage';
import type { FlowNodeData } from '../types/flow';

/** 各入口自行确定作者和 __localNew。加载、粘贴、撤销时不能复用旧用户的权限。 */
export function withLaneRuntime(
  node: Node<FlowNodeData>,
  user: UserPublic | null,
  canvasWritable: boolean,
): Node<FlowNodeData> {
  if (node.type !== 'lane') return node;
  const canEdit = canEditNodeData(node.data, user, canvasWritable);
  return {
    ...node,
    data: { ...node.data, __canEdit: canEdit, readOnly: !canvasWritable },
    draggable: canEdit,
    dragHandle: '.lane-node__title',
    zIndex: -2000,
    focusable: false,
    connectable: false,
  };
}

// 2026-12-21 导入约定：仅保留原文件已有的附加字段，不把它们绑定到 DOM 或面板。
// 写回时再过一次同一白名单，阻止剪贴板或运行时属性覆盖作者、类型和父子关系。
const EXTRA_FIELDS = [
  'style', 'description', 'detailConfig', 'subType', 'backgroundColor', 'label', 'color',
  'relatedNodeIds', 'collapsed', 'expandedSize',
] as const;
export function pickLaneExtras(value: unknown): Pick<StorageNode, (typeof EXTRA_FIELDS)[number]> {
  if (!value || typeof value !== 'object') return {};
  const source = value as Record<string, unknown>;
  return Object.fromEntries(EXTRA_FIELDS.filter(k => Object.prototype.hasOwnProperty.call(source, k) && source[k] !== undefined)
    .map(k => [k, source[k]]));
}

// 底色只接受颜色，不把原文件的背景图、定位、层级或鼠标属性带进页面。
export function lanePaint(value: unknown): string | undefined {
  return typeof value === 'string' && /^(?:#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})|[a-z]+|(?:rgb|hsl)a?\([\d., %/+-]+\))$/i.test(value)
    && (typeof CSS === 'undefined' || CSS.supports('color', value))
    ? value : undefined;
}

// 只记录服务端明确返回、却缺少作者的异常泳道。不能据 creator_id 缺失将它视为本地新增。
export function ownerlessServerLanes(project: { sheets: {id: string; nodes: {id: string; type: string; creator_id?: number}[]}[] }) {
  const ids = new Set<string>();
  for (const sheet of project.sheets) {
    for (const n of sheet.nodes) {
      if (n.type === 'lane' && typeof n.creator_id !== 'number') ids.add(sheet.id + '/' + n.id);
    }
  }
  return ids;
}
