import { z } from 'zod';
import { MarkerType, type Edge, type Node } from '@xyflow/react';
import type { CanvasSheet, FlowConnector, FlowNodeData, SystemStatus } from '../types/flow';
type StorageFlowNode = CanvasSheet['nodes'][number];
import { newEdgeId, newNodeId } from './ids';
import { LANE_COLOR_PRESETS } from './lanes';
import { estimateNodeHeight } from './nodeAutoSize';
import {
  buildAllEdgeGeometries,
  buildEdgeGeometry,
  countCrossingsAgainstOthers,
  countTotalCrossingsFromGeoms,
} from './edgeCrossings';

export const MAX_STRUCTURED_INPUT_BYTES = 2 * 1024 * 1024; // 2MB 硬上限（R3）
// S5 R8：仅允许空串或合法 3/4/6/8 位十六进制颜色，拒绝 5 位与 7 位非法色值
const SAFE_HEX_COLOR_RE = /^$|^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const OPTIMIZE_TIME_BUDGET_MS = 80; // 80ms 时间预算（S0 复审 R3 + S5 R6）
const CANDIDATE_OFFSETS = [0, 24, -24, 48, -48] as const;

const SafeHexColorSchema = z.string().regex(SAFE_HEX_COLOR_RE, '颜色仅支持空串或 #RGB/#RGBA/#RRGGBB/#RRGGBBAA');

const StructuredLaneSchema = z
  .object({
    id: z.string().min(1).max(40),
    name: z.string().trim().min(1, '泳道名称不能为空').max(200),
    background: SafeHexColorSchema.optional(),
  })
  .strict();

const StructuredNodeSchema = z
  .object({
    id: z.string().min(1).max(40),
    laneId: z.string().min(1).max(40),
    row: z.number().int().min(0).max(100),
    name: z.string().trim().min(1, '节点名称不能为空').max(200),
    type: z.enum(['terminator', 'process', 'decision', 'data']).optional(),
    subType: z.enum(['start', 'end']).optional(),
    systemStatus: z.enum(['present', 'absent', 'trace']).optional(),
    description: z.string().max(10000).optional(),
  })
  .strict();

const StructuredEdgeSchema = z
  .object({
    from: z.string().min(1).max(40),
    to: z.string().min(1).max(40),
    label: z.string().max(200).optional(),
    color: SafeHexColorSchema.optional(),
    dashed: z.boolean().optional(),
  })
  .strict();

export const StructuredFlowInputSchema = z
  .object({
    sheetName: z.string().trim().min(1, '页签名称不能为空').max(100),
    lanes: z.array(StructuredLaneSchema).min(1).max(12),
    nodes: z.array(StructuredNodeSchema).min(1).max(200),
    edges: z.array(StructuredEdgeSchema).max(600).default([]),
  })
  .strict()
  .superRefine((val, ctx) => {
    const laneIds = new Set<string>();
    for (const lane of val.lanes) {
      if (laneIds.has(lane.id)) {
        ctx.addIssue({ code: 'custom', message: `泳道 id 重复：${lane.id}`, path: ['lanes'] });
      }
      laneIds.add(lane.id);
    }

    const nodeIds = new Set<string>();
    for (const node of val.nodes) {
      if (nodeIds.has(node.id)) {
        ctx.addIssue({ code: 'custom', message: `节点 id 重复：${node.id}`, path: ['nodes'] });
      }
      nodeIds.add(node.id);
      if (!laneIds.has(node.laneId)) {
        ctx.addIssue({
          code: 'custom',
          message: `节点 ${node.id} 引用的泳道 ${node.laneId} 不存在`,
          path: ['nodes'],
        });
      }
      const nodeType = node.type ?? 'process';
      if (node.subType !== undefined && nodeType !== 'terminator') {
        ctx.addIssue({
          code: 'custom',
          message: `节点 ${node.id} 非 terminator 类型不能设置 subType`,
          path: ['nodes'],
        });
      }
      if (node.systemStatus !== undefined && nodeType === 'terminator') {
        ctx.addIssue({
          code: 'custom',
          message: `节点 ${node.id} 为 terminator 类型不支持系统现状标注`,
          path: ['nodes'],
        });
      }
    }

    for (const edge of val.edges) {
      if (edge.from === edge.to) {
        ctx.addIssue({ code: 'custom', message: `连线禁止自环：${edge.from}`, path: ['edges'] });
      }
      if (!nodeIds.has(edge.from)) {
        ctx.addIssue({ code: 'custom', message: `连线起点不存在：${edge.from}`, path: ['edges'] });
      }
      if (!nodeIds.has(edge.to)) {
        ctx.addIssue({ code: 'custom', message: `连线终点不存在：${edge.to}`, path: ['edges'] });
      }
    }
  });

export type StructuredFlowInput = z.infer<typeof StructuredFlowInputSchema>;

export interface StructuredFlowGenerateResult {
  sheet: CanvasSheet;
  laneCount: number;
  nodeCount: number;
  edgeCount: number;
  crossingPairCount: number;
  optimizedTimedOut: boolean;
}

export const STRUCTURED_FLOW_EXAMPLE_JSON = JSON.stringify(
  {
    sheetName: '需求审批示例流程',
    lanes: [
      { id: 'biz', name: '业务部门', background: '#f0f7ff' },
      { id: 'review', name: '审核岗', background: '#eefaf8' },
      { id: 'it', name: '实施团队', background: '#f5f3ff' },
    ],
    nodes: [
      { id: 'start', laneId: 'biz', row: 0, name: '提交业务申请', type: 'terminator', subType: 'start' },
      { id: 'fill', laneId: 'biz', row: 1, name: '填写需求说明', type: 'process', systemStatus: 'present' },
      { id: 'check', laneId: 'review', row: 1, name: '审核是否通过？', type: 'decision', systemStatus: 'present' },
      { id: 'dev', laneId: 'it', row: 2, name: '排期实施与验证', type: 'process', systemStatus: 'present' },
      { id: 'done', laneId: 'it', row: 3, name: '上线归档', type: 'terminator', subType: 'end' },
    ],
    edges: [
      { from: 'start', to: 'fill' },
      { from: 'fill', to: 'check', label: '送审' },
      { from: 'check', to: 'dev', label: '通过', color: '#059669' },
      { from: 'dev', to: 'done', label: '验收完成' },
    ],
  },
  null,
  2,
);

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

function chooseHandles(
  sCol: number,
  sRow: number,
  tCol: number,
  tRow: number,
): { sourceHandle: string; targetHandle: string } {
  if (sRow === tRow) {
    return sCol <= tCol
      ? { sourceHandle: 'right', targetHandle: 'left-target' }
      : { sourceHandle: 'left', targetHandle: 'right-target' };
  }
  if (sRow < tRow) {
    if (sCol === tCol) return { sourceHandle: 'bottom', targetHandle: 'top-target' };
    return sCol < tCol
      ? { sourceHandle: 'right', targetHandle: 'top-target' }
      : { sourceHandle: 'left', targetHandle: 'top-target' };
  }
  // 回退边（tRow < sRow）
  if (sCol === tCol) return { sourceHandle: 'right', targetHandle: 'right-target' };
  return sCol < tCol
    ? { sourceHandle: 'right', targetHandle: 'left-target' }
    : { sourceHandle: 'left', targetHandle: 'right-target' };
}

function storageToReactFlowNodes(nodes: readonly StorageFlowNode[]): Node<FlowNodeData>[] {
  return nodes.map((n) => ({
    id: n.id,
    type: n.type === 'lane' ? 'lane' : n.type === 'group' ? 'group' : n.type === 'text' ? 'text' : 'custom',
    position: n.position,
    width: n.size.width,
    height: n.size.height,
    data: {
      id: n.id,
      name: n.name,
      type: n.type,
      expandable: n.expandable,
      systemStatus: n.systemStatus as SystemStatus | undefined,
    },
  }));
}

function connectorsToReactFlowEdges(connectors: readonly FlowConnector[]): Edge[] {
  return connectors.map((c) => ({
    id: c.id,
    source: c.sourceID,
    target: c.targetID,
    sourceHandle: c.sourceHandle,
    targetHandle: c.targetHandle,
    data: c.data,
  }));
}

export function generateStructuredFlowFromText(rawText: string): StructuredFlowGenerateResult {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    throw new Error('请输入结构化流程 JSON 内容');
  }
  if (utf8ByteLength(rawText) > MAX_STRUCTURED_INPUT_BYTES) {
    throw new Error('输入内容超过 2MB 体积上限，请精简后再试');
  }

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(rawText);
  } catch {
    throw new Error('JSON 语法解析失败，请检查括号与引号格式');
  }

  const parsed = StructuredFlowInputSchema.safeParse(parsedRaw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new Error(`结构校验失败：${first?.message || '字段不合法'}`);
  }

  const input = parsed.data;
  const LANE_W = 340;
  const NODE_W = 220;
  const ROW_GAP = 64;
  const TOP_PADDING = 72;

  const laneIndexMap = new Map<string, number>();
  input.lanes.forEach((lane, idx) => laneIndexMap.set(lane.id, idx));

  // S5 R5：按泳道维护实际已占用行集合，冲突时顺序顺延至下一个空闲行，彻底杜绝 [0, 0, 1] 碰撞重叠
  const occupiedRowsByCol = new Map<number, Set<number>>();
  const rowMaxHeight = new Map<number, number>();
  const nodeLayoutMeta = new Map<
    string,
    { id: string; col: number; row: number; width: number; height: number }
  >();

  for (const n of input.nodes) {
    const col = laneIndexMap.get(n.laneId)!;
    let occupied = occupiedRowsByCol.get(col);
    if (!occupied) {
      occupied = new Set<number>();
      occupiedRowsByCol.set(col, occupied);
    }
    let effectiveRow = n.row;
    while (occupied.has(effectiveRow)) {
      effectiveRow += 1;
    }
    occupied.add(effectiveRow);

    const nodeType = n.type ?? 'process';
    const width = nodeType === 'decision' ? 200 : NODE_W;
    const height = estimateNodeHeight({
      text: n.name,
      width,
      fontSize: 14,
      nodeType,
    });

    const prevMax = rowMaxHeight.get(effectiveRow) ?? 64;
    rowMaxHeight.set(effectiveRow, Math.max(prevMax, height));

    nodeLayoutMeta.set(n.id, {
      id: newNodeId(),
      col,
      row: effectiveRow,
      width,
      height,
    });
  }

  const sortedRows = Array.from(rowMaxHeight.keys()).sort((a, b) => a - b);
  const rowTopY = new Map<number, number>();
  let cursorY = TOP_PADDING;
  for (const r of sortedRows) {
    rowTopY.set(r, cursorY);
    cursorY += (rowMaxHeight.get(r) ?? 64) + ROW_GAP;
  }
  const laneHeight = Math.max(480, cursorY + 48);

  const storageNodes: StorageFlowNode[] = [];

  // 1. 生成泳道节点（缺省底色按极浅角色色板循环分配）
  input.lanes.forEach((lane, idx) => {
    const bg =
      lane.background && lane.background.length > 0
        ? lane.background
        : LANE_COLOR_PRESETS[idx % LANE_COLOR_PRESETS.length].value;
    storageNodes.push({
      id: newNodeId(),
      name: lane.name,
      type: 'lane',
      expandable: false,
      position: { x: idx * LANE_W, y: 0 },
      size: { width: LANE_W, height: laneHeight },
      style: { background: bg },
    });
  });

  // 2. 生成业务节点
  for (const n of input.nodes) {
    const meta = nodeLayoutMeta.get(n.id)!;
    const nodeType = n.type ?? 'process';
    const centerX = meta.col * LANE_W + LANE_W / 2;
    const rowY = rowTopY.get(meta.row) ?? TOP_PADDING;
    const rowH = rowMaxHeight.get(meta.row) ?? meta.height;

    const storageNode: StorageFlowNode = {
      id: meta.id,
      name: n.name,
      type: nodeType,
      expandable: false,
      position: {
        x: Math.round(centerX - meta.width / 2),
        y: Math.round(rowY + (rowH - meta.height) / 2),
      },
      size: { width: meta.width, height: meta.height },
      ...(n.subType ? { subType: n.subType } : {}),
      ...(n.systemStatus ? { systemStatus: n.systemStatus } : {}),
      ...(n.description ? { detailConfig: { description: n.description } } : {}),
    };
    storageNodes.push(storageNode);
  }

  // 3. 生成连线
  const connectors: FlowConnector[] = input.edges.map((e) => {
    const sMeta = nodeLayoutMeta.get(e.from)!;
    const tMeta = nodeLayoutMeta.get(e.to)!;
    const { sourceHandle, targetHandle } = chooseHandles(sMeta.col, sMeta.row, tMeta.col, tMeta.row);
    const stroke = e.color && e.color.length > 0 ? e.color : '#64748b';
    return {
      id: newEdgeId(),
      sourceID: sMeta.id,
      targetID: tMeta.id,
      sourceHandle,
      targetHandle,
      ...(e.label ? { label: e.label } : {}),
      style: {
        stroke,
        strokeWidth: 1.5,
        ...(e.dashed ? { strokeDasharray: '6 4' } : {}),
      },
      markerEnd: {
        type: MarkerType.ArrowClosed,
        color: stroke,
        width: 16,
        height: 16,
      },
      data: { offset: 0 },
    };
  });

  // 4. 增量降交叉优化（S0 复审 R3 + S5 R6：全过程 80ms 时间预算 + 复用 geoms 仅计数量）
  const startMs = performance.now();
  const optimizeDeadlineMs = startMs + OPTIMIZE_TIME_BUDGET_MS;
  const rfNodes = storageToReactFlowNodes(storageNodes);
  const rfNodeMap = new Map(rfNodes.map((n) => [n.id, n]));
  const rfEdges = connectorsToReactFlowEdges(connectors);
  const geoms = buildAllEdgeGeometries(rfNodes, rfEdges);

  let optimizedTimedOut = false;

  for (let idx = 0; idx < geoms.length; idx++) {
    if (performance.now() >= optimizeDeadlineMs) {
      optimizedTimedOut = true;
      break;
    }
    const baseCrossings = countCrossingsAgainstOthers(geoms[idx], geoms, idx);
    if (baseCrossings === 0) continue;

    let bestOffset = 0;
    let bestCrossings = baseCrossings;
    let bestGeom = geoms[idx];

    for (const candidateOffset of CANDIDATE_OFFSETS) {
      if (candidateOffset === 0) continue;
      if (performance.now() >= optimizeDeadlineMs) {
        optimizedTimedOut = true;
        break;
      }
      const candGeom = buildEdgeGeometry(rfEdges[idx], rfNodeMap, rfNodes, candidateOffset);
      if (!candGeom) continue;
      const candCrossings = countCrossingsAgainstOthers(candGeom, geoms, idx);
      if (candCrossings < bestCrossings) {
        bestCrossings = candCrossings;
        bestOffset = candidateOffset;
        bestGeom = candGeom;
        if (bestCrossings === 0) break;
      }
    }

    if (bestOffset !== 0) {
      geoms[idx] = bestGeom;
      connectors[idx] = {
        ...connectors[idx],
        data: { ...(connectors[idx].data || {}), offset: bestOffset },
      };
      rfEdges[idx] = {
        ...rfEdges[idx],
        data: { ...(rfEdges[idx].data || {}), offset: bestOffset },
      };
    }
  }

  // 直接复用已构建的 geoms 统计总交叉数（零重复构建、零边对对象分配，超时后仅给 20ms 轻扫上限保护主线程）
  const finalDeadlineMs = optimizedTimedOut ? performance.now() + 20 : undefined;
  const finalSummary = countTotalCrossingsFromGeoms(geoms, finalDeadlineMs);
  if (finalSummary.timedOut) {
    optimizedTimedOut = true;
  }

  const sheet: CanvasSheet = {
    id: `s_${newNodeId().slice(2)}`,
    name: input.sheetName,
    nodes: storageNodes,
    connectors,
  };

  return {
    sheet,
    laneCount: input.lanes.length,
    nodeCount: input.nodes.length,
    edgeCount: connectors.length,
    crossingPairCount: finalSummary.count,
    optimizedTimedOut,
  };
}
