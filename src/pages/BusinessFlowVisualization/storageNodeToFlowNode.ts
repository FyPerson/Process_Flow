// 存储节点 → React Flow 节点 的加载映射（BFV processedNodes 的逐节点转换）
//
// 从 BFV index.tsx 的 processedNodes useMemo 原样抽出（S0：为了能脱离 React 单测保存→加载往返）。
// 方案 §4.7 运行时类型分派：
//   group → 'group'（现状）；text → 'text'（S0 新增，修缺陷 #2）；其余 → 'custom'（现状）。
// 方案 §4.5 第 5 项：文本框三字段在所有分支（含分组）原样透传进 data，
// 与保存侧 convertNodesToStorage 四类分支一一对称。

import type { Node } from '@xyflow/react';
import type { FlowDefinition, FlowNodeData } from '../../types/flow';
import type { UserPublic } from '../../auth/api';
import { validSystemStatus, supportsSystemStatus } from '../../utils/systemStatus';
import { lanePaint, pickLaneExtras, withLaneRuntime } from '../../hooks/laneRuntime';
import { canEditNodeData } from '../../auth/canEditNode';
import { pickTextStyleFields } from '../../utils/textStyleFields';
import { buildNodeStyleWithPersistedSize } from './buildNodeStyleWithPersistedSize';

/** 存储节点（FlowDefinition.nodes 元素 + 类型里没声明但 storage 实际存在的字段） */
export type LoadedStorageNode = FlowDefinition['nodes'][number] & {
  hidden?: boolean;
  collapsed?: boolean;
  expandedSize?: { width: number | string; height: number | string };
  description?: string;
};

export interface StorageNodeToFlowNodeContext {
  user: UserPublic | null;
  /** 当前画布是否可写（BFV：baseCanvasWritable && !isPublicAndUnacked） */
  canvasWritable: boolean;
  /** 注入 data.readOnly 让节点组件自己感知（= !canvasWritable） */
  readOnly: boolean;
  serverOwnerMissing?: boolean;
}

export function storageNodeToFlowNode(
  node: LoadedStorageNode,
  ctx: StorageNodeToFlowNodeContext,
): Node<FlowNodeData> {
  const { user, canvasWritable, readOnly } = ctx;

  // P3D-2 step 3 + step 5：__canEdit 派生（普通节点 + group + text 共用）
  // step 3：data.__canEdit 让节点组件本地判定（NodeResizer 显隐 / 双击改名 / 折叠等）
  // step 5：top-level node.draggable 让 React Flow 12 原生层拒绝拖拽，hover 也变 not-allowed
  // 两层共用同一个判定结果，避免重复算
  const nodeCanEdit = canEditNodeData(
    {
      creator_id: node.creator_id,
      __localNew: typeof node.creator_id !== 'number',
    },
    user,
    canvasWritable,
  );

  if (node.type === 'lane') {
    // 服务端导入或加载均有作者。跨页签的未保存新节点还没有 creator_id。
    const background = lanePaint(node.style?.background);
    return withLaneRuntime({
      id: node.id, type: 'lane', position: node.position, hidden: node.hidden,
      width: node.size.width, height: node.size.height,
      style: typeof background === 'string' ? { background } : {},
      data: {
        id: node.id, name: node.name, type: 'lane', expandable: false,
        creator_id: node.creator_id, creator_username: node.creator_username,
        __localNew: !ctx.serverOwnerMissing && typeof node.creator_id !== 'number',
        is_deprecated: node.is_deprecated,
        __laneExtras: pickLaneExtras(node),
        ...pickTextStyleFields(node),
      },
    }, user, canvasWritable && !readOnly);
  }

  // 分组节点特殊处理
  if (node.type === 'group') {
    const width = node.size?.width || 200;
    const height = node.size?.height || 150;

    return {
      id: node.id,
      type: 'group',
      position: node.position,
      style: {
        ...node.style,
        width,
        height,
      },
      hidden: node.hidden,
      data: {
        id: node.id,
        label: node.label || node.name,
        color: node.color || '#3b82f6',
        collapsed: node.collapsed,
        expandedSize: node.expandedSize,
        relatedNodeIds: node.relatedNodeIds || [],
        // 注入 readOnly 让 GroupNode 自己感知（用于 NodeResizer / 双击改名 / 折叠按钮）
        readOnly,
        // P3D-1：节点元信息透传（canEditNodeData 据 creator_id 判定可编辑）
        creator_id: node.creator_id,
        creator_username: node.creator_username,
        // P3D-1 codex 二审 Finding 1：creator_id 缺失派生 __localNew。
        // duplicateSheet 把 storage 节点 strip 后塞进 project，creator_id=undefined；
        // BFV 在 React Flow data 上派生 __localNew=true 让 canEditNodeData 立刻放行；
        // storage 不存 __localNew（migration 0002 + getCanvasFull 权威 hydrate 保证
        // 持久化节点必有 creator_id，不会误判）。
        __localNew: typeof node.creator_id !== 'number',
        // P3D-2 step 3 codex 二审必修 3：派生 __canEdit 让 NodeResizer / GroupNode
        // 折叠 / 对齐工具等"绕过中心 gate 的 direct setNodes"路径能本地判定。
        // 与 __localNew 同模式：__ 前缀 → autoSaveFilter 排除 → 不入 storage。
        __canEdit: nodeCanEdit,
        // P3C：废弃元信息透传到 data（GroupNode 用于半透明 + 角标 + tooltip）
        is_deprecated: node.is_deprecated,
        deprecated_by: node.deprecated_by,
        deprecated_at: node.deprecated_at,
        deprecated_by_username: node.deprecated_by_username,
        // S0（方案 §4.5 第 5 项）：历史分组可能带文本框三字段，原样透传（与保存侧对称）
        ...pickTextStyleFields(node as unknown as Record<string, unknown>),
      } as unknown as FlowNodeData,
      // P3D-2 step 5：节点级 draggable（React Flow 12 原生支持 top-level draggable）
      // canEdit=false 的节点（非作者 / 游客 / 归档）—— 拖拽直接被 React Flow 拒绝
      // 与中心 mutation gate 同源（中心 gate 会再拦一道，这里只是 UI 友好层 + 性能优化避免无效 change）
      draggable: nodeCanEdit,
      zIndex: -1,
    };
  }

  // 文本框（S0 新增分支，方案 §4.7，修缺陷 #2「刷新后渲染成普通流程框」）：
  // 存储 type==='text' → 运行时 type 'text'（注册表里对应 TextNode 组件）。
  // data 满足 §4.7 text 行（data.type='text'、name、三字段、readOnly、creator_*、__localNew、__canEdit），
  // 同时带齐普通分支的其余可保存字段（expandable / description / detailConfig / subType /
  // backgroundColor / relatedNodeIds / 废弃元信息）——否则保存侧 text 分支（= 普通分支全部字段 + 三字段）
  // 会把它们写成 undefined：expandable 是 schema 必填项，且与加载基线比较会产生假 dirty。
  if (node.type === 'text') {
    return {
      id: node.id,
      type: 'text',
      position: node.position,
      style: buildNodeStyleWithPersistedSize(node.style, node.size),
      hidden: node.hidden,
      // 历史入组文本框保持父子关系与相对坐标（§4.9 parentId 行）
      parentId: node.parentId,
      extent: node.parentId ? ('parent' as const) : undefined,
      data: {
        id: node.id,
        name: node.name,
        description: node.description,
        type: 'text',
        expandable: node.expandable,
        detailConfig: node.detailConfig,
        subType: node.subType,
        backgroundColor: node.backgroundColor,
        relatedNodeIds: node.relatedNodeIds,
        readOnly,
        creator_id: node.creator_id,
        creator_username: node.creator_username,
        __localNew: typeof node.creator_id !== 'number',
        __canEdit: nodeCanEdit,
        is_deprecated: node.is_deprecated,
        deprecated_by: node.deprecated_by,
        deprecated_at: node.deprecated_at,
        deprecated_by_username: node.deprecated_by_username,
        ...pickTextStyleFields(node as unknown as Record<string, unknown>),
      },
      draggable: nodeCanEdit,
    };
  }

  // 普通节点
  // #35 修法（codex spec-critique 2026-05-08 推荐方案 B / confidence=high）：
  const status = supportsSystemStatus(node.type) ? validSystemStatus(node.systemStatus) : undefined;
  // 把持久化 size 注入 style.width/height。详见 buildNodeStyleWithPersistedSize.ts 注释。
  // 与 group 节点已有的 size 注入对称。
  return {
    id: node.id,
    type: 'custom',
    position: node.position,
    style: buildNodeStyleWithPersistedSize(node.style, node.size),
    hidden: node.hidden,
    parentId: node.parentId,
    extent: node.parentId ? ('parent' as const) : undefined,
    data: {
      id: node.id,
      name: node.name,
      description: node.description,
      type: node.type,
      expandable: node.expandable,
      detailConfig: node.detailConfig,
      subType: node.subType,
      backgroundColor: node.backgroundColor,
      relatedNodeIds: node.relatedNodeIds,
      ...(status !== undefined ? { systemStatus: status } : {}),
      // 注入 readOnly 让 CustomNode 自己感知（用于 NodeResizer / 双击改名）
      readOnly,
      // P3D-1：节点元信息透传（canEditNodeData 据 creator_id 判定可编辑）
      creator_id: node.creator_id,
      creator_username: node.creator_username,
      // P3D-1 codex 二审 Finding 1：creator_id 缺失派生 __localNew（同分组节点说明）
      __localNew: typeof node.creator_id !== 'number',
      // P3D-2 step 3 codex 二审必修 3：派生 __canEdit（同分组节点说明）
      __canEdit: nodeCanEdit,
      // P3C：废弃元信息透传到 data（CustomNode 用于半透明 + 角标 + tooltip）
      is_deprecated: node.is_deprecated,
      deprecated_by: node.deprecated_by,
      deprecated_at: node.deprecated_at,
      deprecated_by_username: node.deprecated_by_username,
      // S0（方案 §4.5 第 5 项）：历史普通节点可能带文本框三字段，原样透传（与保存侧对称）
      ...pickTextStyleFields(node as unknown as Record<string, unknown>),
    },
    // P3D-2 step 5：节点级 draggable（同分组节点说明）
    // 与中心 mutation gate 同源；这里是 React Flow 12 原生层 + UI 友好层
    draggable: nodeCanEdit,
  };
}
