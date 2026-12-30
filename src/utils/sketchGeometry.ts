// /sketch 屏幕渲染、几何识别与离线 PNG 导出共用的纯几何计算模块
// 严格对齐 方案_20261229_v0.6.md §3.2 / §3.4

import {
  SKETCH_LIMITS,
  SKETCH_ZOOM_MAX,
  SKETCH_ZOOM_MIN,
  type SketchBounds,
  type SketchDocument,
  type SketchNode,
  type SketchPoint,
  type SketchSide,
  type SketchViewport,
} from '../types/sketch.ts';

export interface EdgeGeometry {
  start: SketchPoint;
  c1: SketchPoint;
  c2: SketchPoint;
  end: SketchPoint;
  pathD: string;
  samples: SketchPoint[];
  arrowPolygon: readonly [SketchPoint, SketchPoint, SketchPoint];
  midpoint: SketchPoint;
}

export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  return Math.min(SKETCH_ZOOM_MAX, Math.max(SKETCH_ZOOM_MIN, zoom));
}

/** 安全保留 1 位小数：对有限大数（> 1e15）保持原值避免 v * 10 溢出为 Infinity */
export function roundCoord(v: number): number {
  if (!Number.isFinite(v)) return 0;
  if (Math.abs(v) > 1e15) return v;
  return Math.round(v * 10) / 10;
}

export function screenToWorld(pt: SketchPoint, viewport: SketchViewport): SketchPoint {
  const z = clampZoom(viewport.zoom);
  return {
    x: (pt.x - viewport.x) / z,
    y: (pt.y - viewport.y) / z,
  };
}

export function worldToScreen(pt: SketchPoint, viewport: SketchViewport): SketchPoint {
  const z = clampZoom(viewport.zoom);
  return {
    x: pt.x * z + viewport.x,
    y: pt.y * z + viewport.y,
  };
}

/** 以屏幕锚点（如鼠标指针或画布中心）为不动点缩放视口，保持锚点下的世界坐标不漂移 */
export function zoomViewportAroundPoint(
  viewport: SketchViewport,
  anchorScreen: SketchPoint,
  targetZoom: number,
): SketchViewport {
  const curZoom = clampZoom(viewport.zoom);
  const nextZoom = Math.round(clampZoom(targetZoom) * 1000) / 1000;
  const worldX = (anchorScreen.x - viewport.x) / curZoom;
  const worldY = (anchorScreen.y - viewport.y) / curZoom;
  return {
    x: roundCoord(anchorScreen.x - worldX * nextZoom),
    y: roundCoord(anchorScreen.y - worldY * nextZoom),
    zoom: nextZoom,
  };
}

export function getNodeAnchorPoint(node: SketchNode, side: SketchSide): SketchPoint {
  switch (side) {
    case 'top':
      return { x: node.x + node.width / 2, y: node.y };
    case 'right':
      return { x: node.x + node.width, y: node.y + node.height / 2 };
    case 'bottom':
      return { x: node.x + node.width / 2, y: node.y + node.height };
    case 'left':
      return { x: node.x, y: node.y + node.height / 2 };
  }
}

export function getNodeDiamondPoints(
  node: Pick<SketchNode, 'x' | 'y' | 'width' | 'height'>,
): readonly [SketchPoint, SketchPoint, SketchPoint, SketchPoint] {
  return [
    { x: node.x + node.width / 2, y: node.y },
    { x: node.x + node.width, y: node.y + node.height / 2 },
    { x: node.x + node.width / 2, y: node.y + node.height },
    { x: node.x, y: node.y + node.height / 2 },
  ];
}

function sideNormal(side: SketchSide): SketchPoint {
  switch (side) {
    case 'top':
      return { x: 0, y: -1 };
    case 'right':
      return { x: 1, y: 0 };
    case 'bottom':
      return { x: 0, y: 1 };
    case 'left':
      return { x: -1, y: 0 };
  }
}

function evalCubicBezier(
  p0: SketchPoint,
  c1: SketchPoint,
  c2: SketchPoint,
  p3: SketchPoint,
  t: number,
): SketchPoint {
  const mt = 1 - t;
  const mt2 = mt * mt;
  const t2 = t * t;
  return {
    x: mt2 * mt * p0.x + 3 * mt2 * t * c1.x + 3 * mt * t2 * c2.x + t2 * t * p3.x,
    y: mt2 * mt * p0.y + 3 * mt2 * t * c1.y + 3 * mt * t2 * c2.y + t2 * t * p3.y,
  };
}

export function computeEdgeGeometry(
  sourceNode: SketchNode,
  targetNode: SketchNode,
  sourceSide: SketchSide,
  targetSide: SketchSide,
  sampleSteps = 24,
): EdgeGeometry {
  const start = getNodeAnchorPoint(sourceNode, sourceSide);
  const end = getNodeAnchorPoint(targetNode, targetSide);
  const dist = Math.hypot(end.x - start.x, end.y - start.y);
  const offset = Math.max(36, Math.min(140, dist * 0.4));
  const sn = sideNormal(sourceSide);
  const tn = sideNormal(targetSide);

  const c1: SketchPoint = { x: start.x + sn.x * offset, y: start.y + sn.y * offset };
  const c2: SketchPoint = { x: end.x + tn.x * offset, y: end.y + tn.y * offset };

  const rawSteps = Number.isFinite(sampleSteps) ? Math.floor(sampleSteps) : 24;
  const steps = Math.min(256, Math.max(4, rawSteps));
  const samples: SketchPoint[] = [];
  for (let i = 0; i <= steps; i++) {
    samples.push(evalCubicBezier(start, c1, c2, end, i / steps));
  }

  // 末端切线方向用于生成箭头三角形顶点
  const prev = samples[samples.length - 2];
  let tx = end.x - prev.x;
  let ty = end.y - prev.y;
  const tLen = Math.hypot(tx, ty);
  if (tLen > 1e-6) {
    tx /= tLen;
    ty /= tLen;
  } else {
    tx = -tn.x;
    ty = -tn.y;
  }
  const arrowLen = 12;
  const arrowHalfW = 5.5;
  const baseX = end.x - tx * arrowLen;
  const baseY = end.y - ty * arrowLen;
  const perpX = -ty;
  const perpY = tx;
  const arrowPolygon: readonly [SketchPoint, SketchPoint, SketchPoint] = [
    end,
    { x: baseX + perpX * arrowHalfW, y: baseY + perpY * arrowHalfW },
    { x: baseX - perpX * arrowHalfW, y: baseY - perpY * arrowHalfW },
  ];

  const pathD = `M ${roundCoord(start.x)} ${roundCoord(start.y)} C ${roundCoord(c1.x)} ${roundCoord(c1.y)}, ${roundCoord(c2.x)} ${roundCoord(c2.y)}, ${roundCoord(end.x)} ${roundCoord(end.y)}`;
  const midpoint = evalCubicBezier(start, c1, c2, end, 0.5);

  return { start, c1, c2, end, pathD, samples, arrowPolygon, midpoint };
}

export function distancePointToSegment(p: SketchPoint, a: SketchPoint, b: SketchPoint): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-9) return Math.hypot(p.x - a.x, p.y - a.y);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  const projX = a.x + t * dx;
  const projY = a.y + t * dy;
  return Math.hypot(p.x - projX, p.y - projY);
}

export function distancePointToPolyline(p: SketchPoint, pts: readonly SketchPoint[]): number {
  if (pts.length === 0) return Number.POSITIVE_INFINITY;
  if (pts.length === 1) return Math.hypot(p.x - pts[0].x, p.y - pts[0].y);
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < pts.length - 1; i++) {
    const d = distancePointToSegment(p, pts[i], pts[i + 1]);
    if (d < best) best = d;
  }
  return best;
}

export function segmentsIntersect(
  a1: SketchPoint,
  a2: SketchPoint,
  b1: SketchPoint,
  b2: SketchPoint,
): SketchPoint | null {
  const rX = a2.x - a1.x;
  const rY = a2.y - a1.y;
  const sX = b2.x - b1.x;
  const sY = b2.y - b1.y;
  const denom = rX * sY - rY * sX;
  if (Math.abs(denom) <= 1e-9) return null;
  const qpx = b1.x - a1.x;
  const qpy = b1.y - a1.y;
  const t = (qpx * sY - qpy * sX) / denom;
  const u = (qpx * rY - qpy * rX) / denom;
  if (t >= 0 && t <= 1 && u >= 0 && u <= 1) {
    return { x: a1.x + t * rX, y: a1.y + t * rY };
  }
  return null;
}

export function distanceSegmentToSegment(
  a1: SketchPoint,
  a2: SketchPoint,
  b1: SketchPoint,
  b2: SketchPoint,
): number {
  if (segmentsIntersect(a1, a2, b1, b2)) return 0;
  return Math.min(
    distancePointToSegment(a1, b1, b2),
    distancePointToSegment(a2, b1, b2),
    distancePointToSegment(b1, a1, a2),
    distancePointToSegment(b2, a1, a2),
  );
}

export function distanceSegmentToPolyline(
  a1: SketchPoint,
  a2: SketchPoint,
  poly: readonly SketchPoint[],
): number {
  if (poly.length === 0) return Number.POSITIVE_INFINITY;
  if (poly.length === 1) return distancePointToSegment(poly[0], a1, a2);
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i < poly.length - 1; i++) {
    const d = distanceSegmentToSegment(a1, a2, poly[i], poly[i + 1]);
    if (d < best) best = d;
    if (best === 0) return 0;
  }
  return best;
}

/** 迭代式 Douglas-Peucker 简化（显式区间栈 + 保留标记，零递归栈溢出、零中间数组切片） */
export function simplifyDouglasPeucker(
  points: readonly SketchPoint[],
  epsilon: number,
): SketchPoint[] {
  const n = points.length;
  if (n <= 2) return points.map((p) => ({ x: p.x, y: p.y }));
  const eps = Number.isFinite(epsilon) && epsilon >= 0 ? epsilon : 0;
  const keep = new Uint8Array(n);
  keep[0] = 1;
  keep[n - 1] = 1;

  const stack: number[] = [0, n - 1];
  while (stack.length >= 2) {
    const endIdx = stack.pop()!;
    const startIdx = stack.pop()!;
    if (endIdx - startIdx <= 1) continue;
    const first = points[startIdx];
    const last = points[endIdx];
    let maxDist = -1;
    let splitIdx = -1;
    for (let i = startIdx + 1; i < endIdx; i++) {
      const d = distancePointToSegment(points[i], first, last);
      if (d > maxDist) {
        maxDist = d;
        splitIdx = i;
      }
    }
    if (maxDist > eps && splitIdx > startIdx && splitIdx < endIdx) {
      keep[splitIdx] = 1;
      stack.push(startIdx, splitIdx, splitIdx, endIdx);
    }
  }

  const out: SketchPoint[] = [];
  for (let i = 0; i < n; i++) {
    if (keep[i]) out.push({ x: points[i].x, y: points[i].y });
  }
  return out;
}

/** 落盘前单笔保形抽稀（方案 §3.2：默认 <= 60 点，先做有界预抽稀避免超长笔迹二次方耗时） */
export function decimateStrokeForStorage(
  points: readonly SketchPoint[],
  zoom = 1,
  maxPoints: number = SKETCH_LIMITS.maxPersistedPoints,
): SketchPoint[] {
  if (points.length === 0) return [];
  const cap = Math.max(2, Number.isFinite(maxPoints) ? Math.floor(maxPoints) : SKETCH_LIMITS.maxPersistedPoints);
  if (points.length <= cap) {
    return points.map((p) => ({ x: roundCoord(p.x), y: roundCoord(p.y) }));
  }
  // 预抽稀上界 2000 点，保证 DP 耗时严格有界
  let working: readonly SketchPoint[] = points;
  if (working.length > 2000) {
    const pre: SketchPoint[] = [];
    const lastIdx = working.length - 1;
    for (let i = 0; i < 2000; i++) {
      pre.push(working[Math.round((i * lastIdx) / 1999)]);
    }
    working = pre;
  }
  let eps = 1.5 / clampZoom(zoom);
  let simplified = simplifyDouglasPeucker(working, eps);
  for (let iter = 0; iter < 14 && simplified.length > cap; iter++) {
    eps *= 1.5;
    simplified = simplifyDouglasPeucker(working, eps);
  }
  if (simplified.length > cap) {
    const out: SketchPoint[] = [];
    const lastIdx = simplified.length - 1;
    for (let i = 0; i < cap; i++) {
      const idx = Math.round((i * lastIdx) / (cap - 1));
      out.push(simplified[idx]);
    }
    simplified = out;
  }
  return simplified.map((p) => ({ x: roundCoord(p.x), y: roundCoord(p.y) }));
}

/** 计算包含全部节点、连线路径与箭头、框内墨迹、自由墨迹及描边半宽的联合外接盒 */
export function computeContentBounds(
  doc: Pick<SketchDocument, 'nodes' | 'edges' | 'freeStrokes'>,
  padding = 48,
): SketchBounds | null {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  const expand = (x: number, y: number, halfStroke = 0) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x - halfStroke < minX) minX = x - halfStroke;
    if (y - halfStroke < minY) minY = y - halfStroke;
    if (x + halfStroke > maxX) maxX = x + halfStroke;
    if (y + halfStroke > maxY) maxY = y + halfStroke;
  };

  const nodeMap = new Map<string, SketchNode>();
  const nodeStrokeHalf = 2;
  for (const node of doc.nodes) {
    nodeMap.set(node.id, node);
    expand(node.x, node.y, nodeStrokeHalf);
    expand(node.x + node.width, node.y + node.height, nodeStrokeHalf);
    for (const stroke of node.inkStrokes) {
      const half = Number.isFinite(stroke.width) ? Math.max(0.5, stroke.width / 2) : 1.5;
      for (const p of stroke.points) {
        expand(node.x + p.x, node.y + p.y, half);
      }
    }
  }

  const edgeStrokeHalf = 2;
  for (const edge of doc.edges) {
    const src = nodeMap.get(edge.sourceId);
    const tgt = nodeMap.get(edge.targetId);
    if (!src || !tgt) continue;
    const geom = computeEdgeGeometry(src, tgt, edge.sourceSide, edge.targetSide);
    for (const p of geom.samples) {
      expand(p.x, p.y, edgeStrokeHalf);
    }
    for (const p of geom.arrowPolygon) {
      expand(p.x, p.y, edgeStrokeHalf);
    }
  }

  for (const stroke of doc.freeStrokes) {
    const half = Number.isFinite(stroke.width) ? Math.max(0.5, stroke.width / 2) : 1.5;
    for (const p of stroke.points) {
      expand(p.x, p.y, half);
    }
  }

  if (!Number.isFinite(minX)) return null;
  const pad = Math.max(0, padding);
  return {
    minX: roundCoord(minX - pad),
    minY: roundCoord(minY - pad),
    maxX: roundCoord(maxX + pad),
    maxY: roundCoord(maxY + pad),
  };
}
