// /sketch 手绘草稿 → 正式画布导入请求体（严格对齐 ImportCanvasRequestSchema & MultiCanvasProjectSchema）
// 严格遵循 方案_20261229_v0.6.md §3.4：
// - 显式输出单页签完整四字段 sheets: [{ id, name, nodes, connectors }]（零边必为 []）
// - 白名单字段构造，不展开草稿自有字段，不硬写 style.borderColor
// - 重复旧节点 ID 记入 ambiguousOldIds，隔离歧义关联边防止错连
// - 映射经源码实核的 CustomNode 非对称 Handle ID

import type { SketchDocument, SketchSide } from '../types/sketch.ts';
import { newEdgeId, newNodeId } from './ids.ts';
import { roundCoord } from './sketchGeometry.ts';

const SHORT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const INK_DESCRIPTION_HINT =
  '[手绘白板草稿] 原框内含手写草字，请对照导出的白板 PNG 补录正式标题';

const SOURCE_HANDLE_MAP: Record<SketchSide, string> = {
  top: 'top-source',
  right: 'right',
  bottom: 'bottom',
  left: 'left',
};

const TARGET_HANDLE_MAP: Record<SketchSide, string> = {
  top: 'top-target',
  right: 'right-target',
  bottom: 'bottom-target',
  left: 'left-target',
};

export interface ImportProjectNode {
  id: string;
  name: string;
  type: 'process' | 'decision' | 'terminator';
  position: { x: number; y: number };
  size: { width: number; height: number };
  expandable: false;
  subType?: 'start' | 'end';
  detailConfig?: { description: string };
}

export interface ImportProjectConnector {
  id: string;
  sourceID: string;
  targetID: string;
  sourceHandle: string;
  targetHandle: string;
  edgeType: 'smoothstep';
}

export interface ImportCanvasPayload {
  name: string;
  data: {
    version: 2;
    id: string;
    name: string;
    activeSheetId: string;
    sheets: [
      {
        id: string;
        name: string;
        nodes: ImportProjectNode[];
        connectors: ImportProjectConnector[];
      },
    ];
    createdAt: number;
    updatedAt: number;
  };
}

export interface ConvertSketchOptions {
  nowMs?: number;
  dateLabel?: string;
}

export function canConvertSketchToProject(doc: Pick<SketchDocument, 'nodes'>): boolean {
  return doc.nodes.length > 0;
}

function formatLocalDate(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function clampSize(v: number, fallback: number): number {
  if (!Number.isFinite(v) || v <= 0) return fallback;
  return Math.min(10000, Math.max(1, roundCoord(v)));
}

function isValidShortId(id: string): boolean {
  return typeof id === 'string' && SHORT_ID_RE.test(id);
}

export function sketchDocToImportPayload(
  doc: SketchDocument,
  options: ConvertSketchOptions = {},
): ImportCanvasPayload {
  if (!canConvertSketchToProject(doc)) {
    throw new Error('请先绘制至少 1 个流程节点，纯涂鸦草稿可直接导出 PNG');
  }

  const now = typeof options.nowMs === 'number' && Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const dateLabel = options.dateLabel ?? formatLocalDate(now);
  const rawTitle = (doc.title || '').trim();
  const projectName = (rawTitle.length > 0 ? rawTitle : `手绘白板草稿 ${dateLabel}`).slice(0, 200);
  const sheetName = projectName.slice(0, 100);
  const sheetId = `s_${newNodeId().slice(2)}`;

  // 1. 计算正象限平移偏移（左上角归一化至 (80, 80)）
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  for (const n of doc.nodes) {
    if (Number.isFinite(n.x) && n.x < minX) minX = n.x;
    if (Number.isFinite(n.y) && n.y < minY) minY = n.y;
  }
  const offsetX = Number.isFinite(minX) ? 80 - minX : 0;
  const offsetY = Number.isFinite(minY) ? 80 - minY : 0;

  // 2. 统计旧节点 ID 频次，识别歧义重复 ID（不写入 nodeIdMap，防止边错连）
  const idFreq = new Map<string, number>();
  for (const n of doc.nodes) {
    idFreq.set(n.id, (idFreq.get(n.id) ?? 0) + 1);
  }
  const ambiguousOldIds = new Set<string>();
  for (const [id, count] of idFreq.entries()) {
    if (count > 1) ambiguousOldIds.add(id);
  }

  const usedNodeIds = new Set<string>();
  const nodeIdMap = new Map<string, string>();
  const nodes: ImportProjectNode[] = [];

  for (const n of doc.nodes) {
    const isAmbiguous = ambiguousOldIds.has(n.id);
    let finalId: string;
    if (!isAmbiguous && isValidShortId(n.id) && !usedNodeIds.has(n.id)) {
      finalId = n.id;
    } else {
      do {
        finalId = newNodeId();
      } while (usedNodeIds.has(finalId));
    }
    usedNodeIds.add(finalId);
    if (!isAmbiguous) {
      nodeIdMap.set(n.id, finalId);
    }

    const shiftedX = n.x + offsetX;
    const shiftedY = n.y + offsetY;
    const roundedX = Number.isFinite(shiftedX) ? roundCoord(shiftedX) : 80;
    const roundedY = Number.isFinite(shiftedY) ? roundCoord(shiftedY) : 80;
    const safeX = Number.isFinite(roundedX) ? roundedX : 80;
    const safeY = Number.isFinite(roundedY) ? roundedY : 80;
    const labelFallback =
      n.type === 'decision'
        ? '判断'
        : n.type === 'terminator'
          ? n.subType === 'end'
            ? '结束'
            : '开始'
          : '步骤';
    const cleanName = ((n.label || '').trim() || labelFallback).slice(0, 200);

    const outNode: ImportProjectNode = {
      id: finalId,
      name: cleanName,
      type: n.type,
      position: { x: safeX, y: safeY },
      size: {
        width: clampSize(n.width, 180),
        height: clampSize(n.height, 68),
      },
      expandable: false,
    };

    if (n.type === 'terminator') {
      outNode.subType = n.subType === 'end' ? 'end' : 'start';
    }
    if (Array.isArray(n.inkStrokes) && n.inkStrokes.length > 0) {
      outNode.detailConfig = { description: INK_DESCRIPTION_HINT };
    }
    nodes.push(outNode);
  }

  // 3. 白名单构造 connectors（无边时必为 []，仅映射非歧义且有效的两端）
  const usedEdgeIds = new Set<string>();
  const connectors: ImportProjectConnector[] = [];

  for (const e of doc.edges) {
    const mappedSrc = nodeIdMap.get(e.sourceId);
    const mappedTgt = nodeIdMap.get(e.targetId);
    if (!mappedSrc || !mappedTgt || mappedSrc === mappedTgt) continue;

    let finalEdgeId: string;
    if (isValidShortId(e.id) && !usedEdgeIds.has(e.id)) {
      finalEdgeId = e.id;
    } else {
      do {
        finalEdgeId = newEdgeId();
      } while (usedEdgeIds.has(finalEdgeId));
    }
    usedEdgeIds.add(finalEdgeId);

    connectors.push({
      id: finalEdgeId,
      sourceID: mappedSrc,
      targetID: mappedTgt,
      sourceHandle: SOURCE_HANDLE_MAP[e.sourceSide] ?? 'right',
      targetHandle: TARGET_HANDLE_MAP[e.targetSide] ?? 'left-target',
      edgeType: 'smoothstep',
    });
  }

  return {
    name: projectName,
    data: {
      version: 2,
      id: newNodeId(),
      name: projectName,
      activeSheetId: sheetId,
      sheets: [
        {
          id: sheetId,
          name: sheetName,
          nodes,
          connectors,
        },
      ],
      createdAt: now,
      updatedAt: now,
    },
  };
}
