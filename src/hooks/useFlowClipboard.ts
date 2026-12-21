import { renderOrder } from './laneInteractions';
import { useCallback, useLayoutEffect, useRef } from 'react';
import type { Node, Edge } from '@xyflow/react';
import { safeDeepCopy } from '../utils/deepCopy';
import { newNodeId, newGroupId } from '../utils/ids';
import { getUniqueName } from '../utils/uniqueName';
import type { FlowNodeData } from '../types/flow';
import type { UserPublic } from '../auth/api';
import { withLaneRuntime } from './laneRuntime';
import { canEditNodeData } from '../auth/canEditNode';

const OFFSET_X = 30; // 水平偏移
const OFFSET_Y = 30; // 垂直偏移
const CLIPBOARD_KEY = 'flow-clipboard'; // sessionStorage 键名

const META_KEYS_TO_RESET = [
  'creator_id', 'creator_username', 'created_at',
  'updated_by', 'updated_at',
  'is_deprecated', 'deprecated_by', 'deprecated_at', 'deprecated_by_username',
];

function allocateIds(nodes: Node<FlowNodeData>[]) {
  const ids = new Map<string, string>();
  for (const node of nodes) {
    ids.set(node.id, node.type === 'group' ? newGroupId() : newNodeId());
  }
  return ids;
}

// 仅处理已深拷贝的副本。普通关联和泳道导入时保留的历史关联必须使用同一张 ID 映射。
function remapRelatedIds(data: Record<string, unknown>, ids: ReadonlyMap<string, string>) {
  const related = data.relatedNodeIds;
  if (!Array.isArray(related)) return;
  const mapped = related
    .filter((id): id is string => typeof id === 'string' && ids.has(id))
    .map(id => ids.get(id)!);
  if (mapped.length) data.relatedNodeIds = mapped;
  else delete data.relatedNodeIds;
}

// 满 200 字的泳道名再拼后缀会令整份画布保存失败。仅重名时为后缀预留位置。
function uniqueLaneName(base: string, used: Set<string>): string {
  if (base.length <= 200 && !used.has(base)) return base;
  for (let i = 1; ; i++) {
    const suffix = `_${i}`;
    const prefix = base.slice(0, 200 - suffix.length).replace(/[\uD800-\uDBFF]$/, '');
    const candidate = prefix + suffix;
    if (!used.has(candidate)) return candidate;
  }
}

// P3B codex 二审/三审：把"生成新节点列表 + remap 引用"抽成纯函数，便于单测
// 行为约定：
//  - ID：group 节点用 newGroupId()（g_ 前缀）；其他用 newNodeId()（n_ 前缀）
//  - parentId / position：
//      a) parentId 命中 idMap（父节点也在剪贴板内）→ remap parentId；position **保持原值**
//         （React Flow 子节点 position 是相对父的；新 group 整体偏移后 child 不能再加 OFFSET，
//          否则组内布局错乱 —— 三审 Issue 1）
//      b) parentId 未命中（半组选区，父节点没在剪贴板里）→ 删 parentId/extent；
//         position 加 OFFSET 按"无父孤儿"降级处理（与 c 同款）；**不做绝对坐标转换**
//         （FlowCanvas.copyNodes 只 copy 选中节点，剪贴板里没有源父 position 上下文 ——
//          三审 Issue 2 修法选择 A）。视觉上半组复制出的孤儿子节点会以"父原相对坐标 + OFFSET"
//          出现在画布坐标系，可能偏左上，符合"不支持但不崩"的可预期降级。未来若产品明确
//          要支持，可改 copyNodes 把源父 position 写入剪贴板元信息再扩展此函数。
//      c) 无 parentId（根节点 / 普通节点）→ position + (OFFSET_X, OFFSET_Y) 让粘贴副本可见
//  - relatedNodeIds：只保留并 remap 剪贴板内命中的引用；全不命中则删整个字段
//  - data.id：同步到新 id（与 P3D-2 step 3 helper item.data.id===item.id 一致）
//  - meta：creator_*/updated_*/deprecated_* 全 strip + __localNew=true（当前用户的本地新节点）
//  - name/label 去重：通过 existingNames 走 getUniqueName 避免与画布现有名字冲突。
//    自然规则："Child1" 已存在 → "Child1_1"；连续粘贴 → "Child1_2"、"Child1_3"。
//    复制 "Child1_1" 再粘贴 → 命中 "Child1_1" 已存在 → "Child1_2"（不会累积成 "Child1_1_1"）
//    与 onAddNode/onCreateGroup 的去重规则一致：group 用 label，其他用 name
export function remapClipboardNodes(
  clipboardData: Node<FlowNodeData>[],
  existingNames: string[] = [],
  user: UserPublic | null = null,
  idMap: ReadonlyMap<string, string> = allocateIds(clipboardData),
): Node<FlowNodeData>[] {
  // 名称去重：用一个会随每次分配新名字而扩展的 Set，防止剪贴板内多个节点同名互撞
  // （比如剪贴板里两个都叫 "Child1"，第二个不能也叫 "Child1_1" 如果它已被第一个占了）
  const usedNames = new Set<string>(existingNames);
  return clipboardData.map((node) => {
    const newId = idMap.get(node.id)!;
    const copied = safeDeepCopy(node);
    const cleanData = { ...copied.data };
    for (const key of META_KEYS_TO_RESET) delete cleanData[key];
    cleanData.__localNew = true;
    cleanData.id = newId;
    // preparePaste 已校验目标画布可写，源节点的作者和只读标记不能限制新副本。
    cleanData.readOnly = user === null;
    cleanData.__canEdit = canEditNodeData(cleanData, user, user !== null);
    // name/label 去重：group 用 label 作为显示名，其他用 name
    // （与 onAddNode/onCreateGroup 同口径，见 useFlowOperations.ts）
    const isGroup = node.type === 'group';
    const nameKey = isGroup ? 'label' : 'name';
    const baseName = typeof cleanData[nameKey] === 'string' ? (cleanData[nameKey] as string) : '';
    if (baseName) {
      const uniqueName = node.type === 'lane'
        ? uniqueLaneName(baseName, usedNames)
        : getUniqueName(baseName, usedNames);
      cleanData[nameKey] = uniqueName;
      usedNames.add(uniqueName);
      // group 的 name 字段（兜底显示）也同步，与 onCreateGroup 一致
      if (isGroup && typeof cleanData.name === 'string') {
        cleanData.name = uniqueName;
      }
    }
    remapRelatedIds(cleanData, idMap);
    const extras = cleanData.__laneExtras;
    if (copied.type === 'lane' && extras && typeof extras === 'object' && !Array.isArray(extras)) {
      remapRelatedIds(extras as Record<string, unknown>, idMap);
    }
    const oldParentId = copied.type === 'lane' ? undefined : copied.parentId;
    const parentRemapped = oldParentId ? idMap.get(oldParentId) : undefined;
    // 父被一起复制 → 保留相对坐标（不加 OFFSET）；其他场景（根节点 / 半组孤儿）→ 加 OFFSET
    const shouldOffset = parentRemapped === undefined;
    const result = {
      ...copied,
      id: newId,
      position: shouldOffset
        ? { x: node.position.x + OFFSET_X, y: node.position.y + OFFSET_Y }
        : { x: node.position.x, y: node.position.y },
      selected: true as const,
      draggable: cleanData.__canEdit,
      data: cleanData,
    };
    if (parentRemapped !== undefined) {
      result.parentId = parentRemapped;
    } else {
      delete result.parentId;
      delete (result as { extent?: unknown }).extent;
    }
    return withLaneRuntime(result, user, user !== null);
  });
}

// 从 sessionStorage 读取剪贴板数据
function getClipboardData(): Node<FlowNodeData>[] {
  try {
    const data = sessionStorage.getItem(CLIPBOARD_KEY);
    if (data) {
      return JSON.parse(data);
    }
  } catch (e) {
    console.error('读取剪贴板数据失败', e);
  }
  return [];
}

// 保存剪贴板数据到 sessionStorage
function setClipboardData(nodes: Node<FlowNodeData>[]): void {
  try {
    sessionStorage.setItem(CLIPBOARD_KEY, JSON.stringify(nodes));
  } catch (e) {
    console.error('保存剪贴板数据失败', e);
  }
}

/** 每次用户粘贴只生成一次 ID。React 重放更新函数时，仍按最新节点去重。 */
export function preparePaste(
  clipboard: Node<FlowNodeData>[],
  user: UserPublic | null,
  canvasWritable: boolean,
) {
  if (!user || !canvasWritable || !Array.isArray(clipboard) || !clipboard.length) return null;
  const ids = allocateIds(clipboard);
  return {
    firstId: ids.get(clipboard[0].id)!,
    apply(nodes: Node<FlowNodeData>[]) {
      const names = nodes
        .map(n => n.type === 'group' ? n.data.label || n.data.name : n.data.name)
        .filter((s): s is string => typeof s === 'string' && s.length > 0);
      const added = remapClipboardNodes(clipboard, names, user, ids);
      return nodes.map(n => n.selected ? { ...n, selected: false } : n).concat(added)
        .sort((a, b) => renderOrder(a) - renderOrder(b));
    },
  };
}

export function useFlowClipboard(
  nodes: Node<FlowNodeData>[],
  edges: Edge[],
  saveHistory: (nodes: Node<FlowNodeData>[], edges: Edge[], source: 'paste') => void,
) {
  // 仅在新副本确实进入画布后记一次历史，避免延迟回调记录粘贴前的闭包快照。
  const pendingId = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!pendingId.current || !nodes.some(n => n.id === pendingId.current)) return;
    pendingId.current = null;
    saveHistory(nodes, edges, 'paste');
  }, [nodes, edges, saveHistory]);

  // 复制节点
  const copyNodes = useCallback((selectedNodes: Node<FlowNodeData>[]) => {
    if (selectedNodes.length === 0) {
      return;
    }

    // 深拷贝选中的节点
    const copiedNodes = selectedNodes.map((node) => safeDeepCopy(node));

    // 存储到 sessionStorage（支持跨画布）
    setClipboardData(copiedNodes);
  }, []);

  // 粘贴节点
  const pasteNodes = useCallback(
    (
      setNodes: (updater: (nodes: Node<FlowNodeData>[]) => Node<FlowNodeData>[]) => void,
      user: UserPublic | null,
      canvasWritable: boolean,
    ) => {
      const paste = preparePaste(getClipboardData(), user, canvasWritable);
      if (!paste) return false;
      pendingId.current = paste.firstId;
      setNodes(paste.apply);
      return true;
    },
    [],
  );

  return {
    copyNodes,
    pasteNodes,
  };
}
