import { Position, type Edge, type Node } from '@xyflow/react';
import type { FlowNodeData } from '../types/flow';
import { absoluteCenter } from './lanes';
import { computeDraggableEdgePath } from './edgePath';

export interface Segment2D {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface EdgeGeometry {
  edgeId: string;
  sourceId: string;
  targetId: string;
  sourcePoint: { x: number; y: number };
  targetPoint: { x: number; y: number };
  segments: Segment2D[];
}

export interface EdgeCrossingPair {
  edgeA: string;
  edgeB: string;
}

export interface EdgeCrossingResult {
  crossingEdgeIds: ReadonlySet<string>;
  crossingPairs: ReadonlyArray<EdgeCrossingPair>;
  crossingPairCount: number;
}

const EPS = 1e-6;
const ENDPOINT_TOL = 2.0;
const OVERLAP_TOL = 2.0;

function readNumericSize(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string') {
    const n = parseFloat(value);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

function resolveNodeDimensions(node: Node<FlowNodeData>): { width: number; height: number } {
  const defaultW = node.type === 'group' ? 300 : node.data?.type === 'decision' ? 160 : 180;
  const defaultH = node.type === 'group' ? 200 : node.data?.type === 'decision' ? 76 : 60;
  const width =
    readNumericSize(node.measured?.width) ??
    readNumericSize(node.width) ??
    readNumericSize(node.style?.width) ??
    defaultW;
  const height =
    readNumericSize(node.measured?.height) ??
    readNumericSize(node.height) ??
    readNumericSize(node.style?.height) ??
    defaultH;
  return { width, height };
}

export function normalizeHandlePosition(
  handleId: string | null | undefined,
  fallback: Position,
): Position {
  if (!handleId) return fallback;
  const id = handleId.toLowerCase();
  if (id === 'top' || id.startsWith('top-')) return Position.Top;
  if (id === 'bottom' || id.startsWith('bottom-')) return Position.Bottom;
  if (id === 'left' || id.startsWith('left-')) return Position.Left;
  if (id === 'right' || id.startsWith('right-')) return Position.Right;
  return fallback;
}

function inferDefaultHandlePositions(
  sCenter: { x: number; y: number },
  tCenter: { x: number; y: number },
): { source: Position; target: Position } {
  const dx = tCenter.x - sCenter.x;
  const dy = tCenter.y - sCenter.y;
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0
      ? { source: Position.Right, target: Position.Left }
      : { source: Position.Left, target: Position.Right };
  }
  return dy >= 0
    ? { source: Position.Bottom, target: Position.Top }
    : { source: Position.Top, target: Position.Bottom };
}

function handleAnchorFromCenter(
  center: { x: number; y: number },
  dims: { width: number; height: number },
  pos: Position,
): { x: number; y: number } {
  switch (pos) {
    case Position.Top:
      return { x: center.x, y: center.y - dims.height / 2 };
    case Position.Bottom:
      return { x: center.x, y: center.y + dims.height / 2 };
    case Position.Left:
      return { x: center.x - dims.width / 2, y: center.y };
    case Position.Right:
      return { x: center.x + dims.width / 2, y: center.y };
  }
}

export function parseSvgPathToSegments(d: string): Segment2D[] {
  const pts: Array<{ x: number; y: number }> = [];
  const tokens = d.match(/[ML]|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/gi) || [];
  let i = 0;
  let cmd = '';
  while (i < tokens.length) {
    const tk = tokens[i];
    if (tk === 'M' || tk === 'L' || tk === 'm' || tk === 'l') {
      cmd = tk;
      i++;
    } else if (cmd === 'M' || cmd === 'L') {
      const x = Number(tokens[i]);
      const y = Number(tokens[i + 1]);
      i += 2;
      if (Number.isFinite(x) && Number.isFinite(y)) {
        pts.push({ x, y });
      }
    } else {
      i++;
    }
  }

  const rawSegments: Segment2D[] = [];
  for (let k = 0; k < pts.length - 1; k++) {
    const a = pts[k];
    const b = pts[k + 1];
    if (Math.hypot(a.x - b.x, a.y - b.y) > 0.5) {
      rawSegments.push({ x1: a.x, y1: a.y, x2: b.x, y2: b.y });
    }
  }

  // 合并相邻同向共线段（如 getSmoothStepPath 生成的 offset 段 + 延伸段），保证每条折线段对应真实拐角间直段
  const merged: Segment2D[] = [];
  for (const seg of rawSegments) {
    if (merged.length === 0) {
      merged.push({ ...seg });
      continue;
    }
    const prev = merged[merged.length - 1];
    const pDx = prev.x2 - prev.x1;
    const pDy = prev.y2 - prev.y1;
    const cDx = seg.x2 - seg.x1;
    const cDy = seg.y2 - seg.y1;
    const pLen = Math.hypot(pDx, pDy);
    const cLen = Math.hypot(cDx, cDy);
    const isSameDir =
      pLen > EPS &&
      cLen > EPS &&
      Math.abs(cross2D(pDx, pDy, cDx, cDy)) <= 1e-4 * pLen * cLen &&
      pDx * cDx + pDy * cDy > 0;
    if (isSameDir) {
      prev.x2 = seg.x2;
      prev.y2 = seg.y2;
    } else {
      merged.push({ ...seg });
    }
  }
  return merged;
}

function pointsClose(a: { x: number; y: number }, b: { x: number; y: number }, tol = ENDPOINT_TOL): boolean {
  return Math.hypot(a.x - b.x, a.y - b.y) <= tol;
}

function cross2D(ax: number, ay: number, bx: number, by: number): number {
  return ax * by - ay * bx;
}

/**
 * 一般二维线段求交及共线投影重叠检测（含正交与任意斜线段，闭环 S0 复审 R1）。
 * 返回：
 * - kind: 'none' | 'point' | 'collinear_overlap'
 * - point: 点交时的交点坐标
 * - overlapLength: 共线重叠段长度
 */
export function intersectSegments2D(
  a: Segment2D,
  b: Segment2D,
): { kind: 'none' } | { kind: 'point'; x: number; y: number } | { kind: 'collinear_overlap'; overlapLength: number } {
  // 包围盒快筛
  const axMin = Math.min(a.x1, a.x2);
  const axMax = Math.max(a.x1, a.x2);
  const ayMin = Math.min(a.y1, a.y2);
  const ayMax = Math.max(a.y1, a.y2);
  const bxMin = Math.min(b.x1, b.x2);
  const bxMax = Math.max(b.x1, b.x2);
  const byMin = Math.min(b.y1, b.y2);
  const byMax = Math.max(b.y1, b.y2);

  if (axMax + 1 < bxMin || bxMax + 1 < axMin || ayMax + 1 < byMin || byMax + 1 < ayMin) {
    return { kind: 'none' };
  }

  const rX = a.x2 - a.x1;
  const rY = a.y2 - a.y1;
  const sX = b.x2 - b.x1;
  const sY = b.y2 - b.y1;
  const lenA = Math.hypot(rX, rY);
  const lenB = Math.hypot(sX, sY);
  if (lenA < EPS || lenB < EPS) return { kind: 'none' };

  const denom = cross2D(rX, rY, sX, sY);
  const qpx = b.x1 - a.x1;
  const qpy = b.y1 - a.y1;

  // 平行或共线（按归一化夹角正弦判断，避免大坐标下数值放大）
  if (Math.abs(denom) <= 1e-4 * lenA * lenB) {
    const perpDist = Math.abs(cross2D(qpx, qpy, rX, rY)) / lenA;
    if (perpDist > 1.2) return { kind: 'none' };

    // 投影到 a 的单位方向向量上
    const ux = rX / lenA;
    const uy = rY / lenA;
    const t0 = (b.x1 - a.x1) * ux + (b.y1 - a.y1) * uy;
    const t1 = (b.x2 - a.x1) * ux + (b.y2 - a.y1) * uy;
    const bProjMin = Math.min(t0, t1);
    const bProjMax = Math.max(t0, t1);
    const overlap = Math.min(lenA, bProjMax) - Math.max(0, bProjMin);
    if (overlap > OVERLAP_TOL) {
      return { kind: 'collinear_overlap', overlapLength: overlap };
    }
    return { kind: 'none' };
  }

  const t = cross2D(qpx, qpy, sX, sY) / denom;
  const u = cross2D(qpx, qpy, rX, rY) / denom;
  if (t >= -1e-4 && t <= 1 + 1e-4 && u >= -1e-4 && u <= 1 + 1e-4) {
    return {
      kind: 'point',
      x: a.x1 + t * rX,
      y: a.y1 + t * rY,
    };
  }
  return { kind: 'none' };
}

/**
 * 两条边是否构成实质交叉（闭环 S0 R5 同端点分叉规则）：
 * 1. 若两条边起止连接点完全相同（同向或反向完全重合双边），判为交叉。
 * 2. 若共享同一真实连接点（<=2px），豁免从该共享连接点连续延伸的首段/末段重合（常规分叉/汇合），
 *    但分叉后后续段再相交或同节点不同 handle 相交一律判为交叉。
 * 3. 非共享端点处的任意线段相交或共线重叠 (>2px)，判为交叉。
 */
export function doEdgeGeometriesCross(a: EdgeGeometry, b: EdgeGeometry): boolean {
  if (a.segments.length === 0 || b.segments.length === 0) return false;

  const sameForward =
    pointsClose(a.sourcePoint, b.sourcePoint) && pointsClose(a.targetPoint, b.targetPoint);
  const sameReverse =
    pointsClose(a.sourcePoint, b.targetPoint) && pointsClose(a.targetPoint, b.sourcePoint);
  if (sameForward || sameReverse) {
    // S5 R7：起止连接点完全相同的双边，先独立检查短线段完全重合（兼容 0.5–2px 短直线），再检查任意相交/共线重叠
    for (const sa of a.segments) {
      for (const sb of b.segments) {
        const sameSegForward =
          pointsClose({ x: sa.x1, y: sa.y1 }, { x: sb.x1, y: sb.y1 }) &&
          pointsClose({ x: sa.x2, y: sa.y2 }, { x: sb.x2, y: sb.y2 });
        const sameSegReverse =
          pointsClose({ x: sa.x1, y: sa.y1 }, { x: sb.x2, y: sb.y2 }) &&
          pointsClose({ x: sa.x2, y: sa.y2 }, { x: sb.x1, y: sb.y1 });
        if (sameSegForward || sameSegReverse) return true;
        const res = intersectSegments2D(sa, sb);
        if (res.kind !== 'none') return true;
      }
    }
  }

  // 收集两边共享的真实连接点（最多 1 个；2 个已在上方处理）
  const sharedAnchors: Array<{ x: number; y: number; aIsStart: boolean; bIsStart: boolean }> = [];
  if (pointsClose(a.sourcePoint, b.sourcePoint)) {
    sharedAnchors.push({ ...a.sourcePoint, aIsStart: true, bIsStart: true });
  }
  if (pointsClose(a.sourcePoint, b.targetPoint)) {
    sharedAnchors.push({ ...a.sourcePoint, aIsStart: true, bIsStart: false });
  }
  if (pointsClose(a.targetPoint, b.sourcePoint)) {
    sharedAnchors.push({ ...a.targetPoint, aIsStart: false, bIsStart: true });
  }
  if (pointsClose(a.targetPoint, b.targetPoint)) {
    sharedAnchors.push({ ...a.targetPoint, aIsStart: false, bIsStart: false });
  }

  // 若两条边从同一共享连接点出发/抵达且首段（或末段）共线重合，记录分叉/汇合点（仅豁免该点处的 T 型碰触）
  const sharedJunctionPoints: Array<{ x: number; y: number; aIdx: number; bIdx: number; aAdj: number; bAdj: number }> = [];
  for (const anchor of sharedAnchors) {
    const aIdx = anchor.aIsStart ? 0 : a.segments.length - 1;
    const bIdx = anchor.bIsStart ? 0 : b.segments.length - 1;
    const sa = a.segments[aIdx];
    const sb = b.segments[bIdx];
    const overlapCheck = intersectSegments2D(sa, sb);
    if (overlapCheck.kind === 'collinear_overlap') {
      const aOtherEnd = anchor.aIsStart ? { x: sa.x2, y: sa.y2 } : { x: sa.x1, y: sa.y1 };
      const bOtherEnd = anchor.bIsStart ? { x: sb.x2, y: sb.y2 } : { x: sb.x1, y: sb.y1 };
      const lenA = Math.hypot(sa.x2 - sa.x1, sa.y2 - sa.y1);
      const lenB = Math.hypot(sb.x2 - sb.x1, sb.y2 - sb.y1);
      const junction = lenA <= lenB ? aOtherEnd : bOtherEnd;
      sharedJunctionPoints.push({
        x: junction.x,
        y: junction.y,
        aIdx,
        bIdx,
        aAdj: anchor.aIsStart ? 1 : a.segments.length - 2,
        bAdj: anchor.bIsStart ? 1 : b.segments.length - 2,
      });
    }
  }

  for (let i = 0; i < a.segments.length; i++) {
    const sa = a.segments[i];
    for (let j = 0; j < b.segments.length; j++) {
      const sb = b.segments[j];
      const res = intersectSegments2D(sa, sb);
      if (res.kind === 'none') continue;

      if (res.kind === 'point') {
        const isAtSharedAnchor = sharedAnchors.some((anchor) => {
          const aMatch = anchor.aIsStart ? i === 0 : i === a.segments.length - 1;
          const bMatch = anchor.bIsStart ? j === 0 : j === b.segments.length - 1;
          return aMatch && bMatch && pointsClose(res, anchor, ENDPOINT_TOL);
        });
        const isAtSharedJunction = sharedJunctionPoints.some((jp) => {
          const aNear = i === jp.aIdx || i === jp.aAdj;
          const bNear = j === jp.bIdx || j === jp.bAdj;
          return aNear && bNear && pointsClose(res, jp, ENDPOINT_TOL);
        });
        if (!isAtSharedAnchor && !isAtSharedJunction) return true;
      } else {
        // collinear_overlap：仅豁免从共享连接点直接出发/抵达的首段或末段重合
        const isSharedTerminalOverlap = sharedAnchors.some((anchor) => {
          const aMatch = anchor.aIsStart ? i === 0 : i === a.segments.length - 1;
          const bMatch = anchor.bIsStart ? j === 0 : j === b.segments.length - 1;
          return aMatch && bMatch;
        });
        if (!isSharedTerminalOverlap) return true;
      }
    }
  }

  return false;
}

export function buildEdgeGeometry(
  edge: Edge,
  nodeMap: ReadonlyMap<string, Node<FlowNodeData>>,
  allNodes: readonly Node<FlowNodeData>[],
  offsetOverride?: number,
): EdgeGeometry | null {
  if (edge.hidden) return null;
  const sNode = nodeMap.get(edge.source);
  const tNode = nodeMap.get(edge.target);
  if (!sNode || !tNode || sNode.hidden || tNode.hidden) return null;
  if (sNode.type === 'lane' || tNode.type === 'lane') return null;

  const sCenter = absoluteCenter(sNode, allNodes);
  const tCenter = absoluteCenter(tNode, allNodes);
  if (
    !Number.isFinite(sCenter.x) ||
    !Number.isFinite(sCenter.y) ||
    !Number.isFinite(tCenter.x) ||
    !Number.isFinite(tCenter.y)
  ) {
    return null;
  }

  const sDims = resolveNodeDimensions(sNode);
  const tDims = resolveNodeDimensions(tNode);
  const defaults = inferDefaultHandlePositions(sCenter, tCenter);
  const sourcePosition = normalizeHandlePosition(edge.sourceHandle, defaults.source);
  const targetPosition = normalizeHandlePosition(edge.targetHandle, defaults.target);

  const sourcePoint = handleAnchorFromCenter(sCenter, sDims, sourcePosition);
  const targetPoint = handleAnchorFromCenter(tCenter, tDims, targetPosition);
  const rawOffset = offsetOverride !== undefined ? offsetOverride : (edge.data?.offset as number | undefined);
  const offset = typeof rawOffset === 'number' && Number.isFinite(rawOffset) ? rawOffset : 0;

  const { edgePath } = computeDraggableEdgePath({
    sourceX: sourcePoint.x,
    sourceY: sourcePoint.y,
    targetX: targetPoint.x,
    targetY: targetPoint.y,
    sourcePosition,
    targetPosition,
    offset,
  });

  const segments = parseSvgPathToSegments(edgePath);
  return {
    edgeId: edge.id,
    sourceId: edge.source,
    targetId: edge.target,
    sourcePoint,
    targetPoint,
    segments,
  };
}

export function buildAllEdgeGeometries(
  nodes: readonly Node<FlowNodeData>[],
  edges: readonly Edge[],
): EdgeGeometry[] {
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const result: EdgeGeometry[] = [];
  for (const edge of edges) {
    const geom = buildEdgeGeometry(edge, nodeMap, nodes);
    if (geom) result.push(geom);
  }
  return result;
}

/** 增量统计单条候选边与其余边的交叉数（O(E)，供 S2 生成器 R3 性能优化复用） */
export function countCrossingsAgainstOthers(
  candidate: EdgeGeometry,
  allGeoms: readonly EdgeGeometry[],
  skipIndex: number,
): number {
  let count = 0;
  for (let i = 0; i < allGeoms.length; i++) {
    if (i === skipIndex) continue;
    if (doEdgeGeometriesCross(candidate, allGeoms[i])) {
      count++;
    }
  }
  return count;
}

/** 基于既有 EdgeGeometry 数组仅统计总交叉边对数（零重复构建、零边对对象分配，支持时间预算截止） */
export function countTotalCrossingsFromGeoms(
  geoms: readonly EdgeGeometry[],
  deadlineMs?: number,
): { count: number; timedOut: boolean } {
  let count = 0;
  for (let i = 0; i < geoms.length; i++) {
    if (deadlineMs !== undefined && performance.now() >= deadlineMs) {
      return { count, timedOut: true };
    }
    for (let j = i + 1; j < geoms.length; j++) {
      if (doEdgeGeometriesCross(geoms[i], geoms[j])) {
        count++;
      }
    }
  }
  return { count, timedOut: false };
}

export function detectEdgeCrossings(
  nodes: readonly Node<FlowNodeData>[],
  edges: readonly Edge[],
): EdgeCrossingResult {
  const geoms = buildAllEdgeGeometries(nodes, edges);
  const crossingEdgeIds = new Set<string>();
  const crossingPairs: EdgeCrossingPair[] = [];

  for (let i = 0; i < geoms.length; i++) {
    for (let j = i + 1; j < geoms.length; j++) {
      if (doEdgeGeometriesCross(geoms[i], geoms[j])) {
        crossingEdgeIds.add(geoms[i].edgeId);
        crossingEdgeIds.add(geoms[j].edgeId);
        crossingPairs.push({ edgeA: geoms[i].edgeId, edgeB: geoms[j].edgeId });
      }
    }
  }

  return {
    crossingEdgeIds,
    crossingPairs,
    crossingPairCount: crossingPairs.length,
  };
}
