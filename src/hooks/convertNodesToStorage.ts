// React Flow 节点 → 存储节点 的保存转换（真正的保存链路）
//
// 从 useMultiCanvas.ts 原样抽出（S0 起为了能脱离 React 单测往返；逻辑变化只有「文本框三字段透传 + text 分支」）。
// 保存契约见 docs/规划/泳道与系统现状标注/方案_20261218_v0.4.md §4.9：
// 公共字段一律保留，只过滤运行时派生属性（__ 前缀、measured、internals、readOnly、运行时 zIndex/dragHandle）。

import type { Node } from '@xyflow/react';
import type { FlowNodeData } from '../types/flow';
import { supportsSystemStatus, validSystemStatus } from '../utils/systemStatus';
import { pickLaneExtras } from './laneRuntime';
import { pickTextStyleFields } from '../utils/textStyleFields';

// 存储节点格式（用于保存）
export interface StorageNode {
  id: string;
  name: string;
  type: string;
  position: { x: number; y: number };
  size: { width: number; height: number };
  expandable: boolean;
  style?: React.CSSProperties;
  parentId?: string;
  hidden?: boolean;
  // 分组节点专用
  label?: string;
  color?: string;
  collapsed?: boolean;
  expandedSize?: { width: number | string; height: number | string };
  relatedNodeIds?: string[];
  // 普通节点
  description?: string;
  detailConfig?: unknown;
  subType?: 'start' | 'end';
  backgroundColor?: string;
  systemStatus?: FlowNodeData['systemStatus'];
  // P3C/P3D-1 元信息（服务端 stripServerAttributionForSaveInput 会清掉伪造值，
  // 客户端原样回传是为了让本地 dirty 判断稳定 + 切 sheet 不丢 creator）
  creator_id?: number;
  creator_username?: string;
  is_deprecated?: boolean;
  // 文本框样式字段（所有分支经 pickTextStyleFields 原样透传，未设置时不产生键）
  textFontFamily?: 'heiti' | 'yahei' | 'kaiti' | 'songti' | 'fangsong';
  textFontSize?: number;
  textColor?: string;
  textBackgroundColor?: string;
  textBorderColor?: string;
  textAlign?: 'left' | 'center' | 'right';
}

// 过滤保存时不需要的字段
// readOnly 是 caller 注入到 node.data / edge.data 的运行时 UI 标记，不能被 storage 保存
// （否则 readOnly: true 会进数据库，下一个登录用户加载时这条边/节点会被错认为只读）
export const autoSaveFilter = (key: string) => {
  return !key.startsWith('__')
    && key !== 'measured'
    && key !== 'internals'
    && key !== 'readOnly';
};

// 安全深拷贝
export function safeDeepCopy<T>(obj: T, filter?: (key: string) => boolean): T {
  if (obj === null || typeof obj !== 'object') {
    return obj;
  }

  if (Array.isArray(obj)) {
    return obj.map((item) => safeDeepCopy(item, filter)) as unknown as T;
  }

  const result: Record<string, unknown> = {};
  for (const key in obj) {
    if (Object.prototype.hasOwnProperty.call(obj, key)) {
      if (!filter || filter(key)) {
        result[key] = safeDeepCopy((obj as Record<string, unknown>)[key], filter);
      }
    }
  }
  return result as T;
}

// 将 React Flow 节点转换为存储格式
export function convertNodesToStorage(nodes: Node<FlowNodeData>[]): StorageNode[] {
  return nodes.map((node) => {
    if (node.type === 'lane') {
      // NodeResizer 写顶层尺寸。未改动时保留持久化值，不把测量取整或布局属性带入存储。
      const background = node.style?.background;
      const extras = pickLaneExtras(node.data.__laneExtras);
      return {
        ...extras,
        id: node.id, type: 'lane', name: node.data.name, position: node.position,
        size: {
          width: node.width ?? node.measured?.width ?? 320,
          height: node.height ?? node.measured?.height ?? 600,
        },
        ...(background !== undefined ? { style: { ...extras.style, background } } : {}),
        expandable: false, hidden: node.hidden, is_deprecated: node.data.is_deprecated,
        creator_id: node.data.creator_id, creator_username: node.data.creator_username,
        ...pickTextStyleFields(node.data),
      };
    }

    if (node.type === 'group') {
      const groupData = node.data as unknown as Record<string, unknown>;
      const actualWidth =
        node.measured?.width ||
        (node as unknown as Record<string, unknown>).width ||
        (typeof node.style?.width === 'number' ? node.style.width : 200);
      const actualHeight =
        node.measured?.height ||
        (node as unknown as Record<string, unknown>).height ||
        (typeof node.style?.height === 'number' ? node.style.height : 150);

      return {
        id: node.id,
        name: (groupData.label as string) || '分组',
        type: 'group' as const,
        position: node.position,
        size: {
          width: actualWidth as number,
          height: actualHeight as number,
        },
        style: safeDeepCopy(node.style, autoSaveFilter),
        expandable: false,
        hidden: node.hidden,
        label: groupData.label as string,
        color: groupData.color as string,
        collapsed: groupData.collapsed as boolean,
        expandedSize: groupData.expandedSize as { width: number; height: number },
        relatedNodeIds: (groupData.relatedNodeIds as string[]) || [],
        // P3C：is_deprecated 必须传回服务端，让 deltaB 能识别 false→true。
        is_deprecated: groupData.is_deprecated as boolean | undefined,
        // P3D-1 codex 必修 3：creator_id/creator_username 必须反向透传 ——
        // 否则切 sheet 后内部 setNodes 触发 onDataChange→ project 同步丢失这两字段，
        // 下次 React Flow 节点重新构造时拿不到 creator，canEditNodeData() 失去依据。
        // deprecated_by/at/username 是派生显示字段，不需回传（getCanvasFull 从 meta 重新 hydrate）。
        creator_id: groupData.creator_id as number | undefined,
        creator_username: groupData.creator_username as string | undefined,
        // S0（方案 §4.9）：历史分组可能带文本框三字段，原样透传，否则进白名单后会被当成删除
        ...pickTextStyleFields(groupData),
      };
    }

    // 文本框节点（S0 新增分支，方案 §4.9）：
    // = 普通节点分支的全部字段 + 文本框三字段，不删任何现有字段（含 parentId ——
    // 历史入组文本框保持父子关系与相对坐标）。运行时派生属性由 autoSaveFilter / 显式取值过滤。
    if (node.type === 'text') {
      return {
        id: node.id,
        name: node.data.name,
        description: node.data.description as string,
        type: 'text',
        position: node.position,
        size: {
          width:
            typeof node.style?.width === 'number'
              ? node.style.width
              : node.measured?.width || 150,
          height:
            typeof node.style?.height === 'number'
              ? node.style.height
              : node.measured?.height || 40,
        },
        style: safeDeepCopy(node.style, autoSaveFilter),
        expandable: node.data.expandable,
        hidden: node.hidden,
        detailConfig: safeDeepCopy(node.data.detailConfig, autoSaveFilter),
        subType: node.data.subType,
        backgroundColor: node.data.backgroundColor,
        parentId: node.parentId,
        relatedNodeIds: node.data.relatedNodeIds,
        is_deprecated: node.data.is_deprecated as boolean | undefined,
        creator_id: node.data.creator_id as number | undefined,
        creator_username: node.data.creator_username as string | undefined,
        ...pickTextStyleFields(node.data),
      };
    }

    // 普通节点
    const status = supportsSystemStatus(node.data.type) ? validSystemStatus(node.data.systemStatus) : undefined;
    return {
      id: node.id,
      name: node.data.name,
      description: node.data.description as string,
      type: node.data.type,
      position: node.position,
      size: {
        width:
          typeof node.style?.width === 'number'
            ? node.style.width
            : node.measured?.width || 150,
        height:
          typeof node.style?.height === 'number'
            ? node.style.height
            : node.measured?.height || 40,
      },
      style: safeDeepCopy(node.style, autoSaveFilter),
      expandable: node.data.expandable,
      hidden: node.hidden,
      detailConfig: safeDeepCopy(node.data.detailConfig, autoSaveFilter),
      subType: node.data.subType,
      backgroundColor: node.data.backgroundColor,
      parentId: node.parentId,
      relatedNodeIds: node.data.relatedNodeIds,
      // P3C：is_deprecated 必须回传服务端（参见上方分组节点说明）
      is_deprecated: node.data.is_deprecated as boolean | undefined,
      // P3D-1 codex 必修 3：creator_id/creator_username 反向透传（同分组节点说明）
      creator_id: node.data.creator_id as number | undefined,
      creator_username: node.data.creator_username as string | undefined,
      ...(status !== undefined ? { systemStatus: status } : {}),
      // S0（方案 §4.9）：历史普通节点可能带文本框三字段，原样透传（编辑入口仍只在文本框）
      ...pickTextStyleFields(node.data),
    };
  });
}
