// /sketch 触控手绘白板纯函数几何识别引擎与 pendingSlash 时序状态辅助
// 严格对齐 方案_20261229_v0.6.md §3.3.2 & §3.3.3

import {
  DEFAULT_STROKE_COLOR,
  DEFAULT_STROKE_WIDTH,
  SKETCH_LIMITS,
  SKETCH_MIN_NODE_SIZE,
  SLASH_TIMER_DELAY_MS,
  SLASH_WINDOW_MS,
  type PendingSlash,
  type RecognizeResult,
  type SketchEdge,
  type SketchNode,
  type SketchNodeType,
  type SketchPoint,
  type SketchSide,
  type SketchStroke,
  type SketchTerminatorSubType,
  type SlashSlant,
} from '../types/sketch.ts';
import { newStrokeId } from './ids.ts';
import {
  clampZoom,
  computeEdgeGeometry,
  distancePointToPolyline,
  distancePointToSegment,
  distanceSegmentToPolyline,
  getNodeDiamondPoints,
  roundCoord,
  segmentsIntersect,
  simplifyDouglasPeucker,
} from './sketchGeometry.ts';

export interface RecognizeInput {
  rawPoints: readonly SketchPoint[];
  nodes: readonly SketchNode[];
  edges: readonly SketchEdge[];
  zoom: number;
  pendingSlash: PendingSlash | null;
  strokeDownAtMs: number;
  strokeUpAtMs: number;
  color?: string;
  width?: number;
  nextSlashId?: () => number;
  nextStrokeId?: () => string;
}

export type PendingTimeoutAction =
  | { action: 'ignore'; pending: PendingSlash | null; flushedStroke: null }
  | { action: 'reschedule'; delayMs: number; pending: PendingSlash; flushedStroke: null }
  | { action: 'flush'; pending: null; flushedStroke: SketchStroke };

let internalSlashSeq = 1;

function defaultNextSlashId(): number {
  return internalSlashSeq++;
}

export function computePathLength(points: readonly SketchPoint[]): number {
  let len = 0;
  for (let i = 1; i < points.length; i++) {
    len += Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y);
  }
  return len;
}

const MAX_RESAMPLED_POINTS = 2000;
const MAX_SELF_INTERSECT_POINTS = 160;

export interface ResampleResult {
  points: SketchPoint[];
  aborted: boolean;
}

/** 等距线性重采样（带采样数量预算与严格推进校验，防止大浮点坐标 ULP 舍入导致死循环） */
export function resampleStrokeSafe(
  points: readonly SketchPoint[],
  step: number,
  maxPoints = MAX_RESAMPLED_POINTS,
): ResampleResult {
  if (points.length === 0) return { points: [], aborted: false };
  if (points.length === 1 || !Number.isFinite(step) || step <= 0) {
    return { points: [{ x: points[0].x, y: points[0].y }], aborted: false };
  }
  const rawBudget = Number.isFinite(maxPoints) ? Math.floor(maxPoints) : MAX_RESAMPLED_POINTS;
  const budget = Math.min(MAX_RESAMPLED_POINTS, Math.max(2, rawBudget));
  const out: SketchPoint[] = [{ x: points[0].x, y: points[0].y }];
  const maxStepOps = budget * 2;
  let stepOps = 0;
  let carry = 0;
  for (let i = 1; i < points.length; i++) {
    const p0 = points[i - 1];
    const p1 = points[i];
    const dx = p1.x - p0.x;
    const dy = p1.y - p0.y;
    const segLen = Math.hypot(dx, dy);
    if (!Number.isFinite(segLen)) {
      return { points: out, aborted: true };
    }
    if (segLen <= 1e-9) continue;

    // 沿原线段用标量距离 pos 采样，区分合法折返与当前线段内浮点 ULP 坍缩
    let pos = step - carry;
    if (pos < 0) pos = 0;
    let segPrevX = p0.x;
    let segPrevY = p0.y;
    let segPrevPos = 0;
    while (pos <= segLen) {
      if (stepOps >= maxStepOps) {
        return { points: out, aborted: true };
      }
      stepOps++;
      const t = pos / segLen;
      const nx = p0.x + dx * t;
      const ny = p0.y + dy * t;
      if (!Number.isFinite(nx) || !Number.isFinite(ny)) {
        return { points: out, aborted: true };
      }
      const segDeltaPos = pos - segPrevPos;
      const segMoved = Math.hypot(nx - segPrevX, ny - segPrevY);
      if (segDeltaPos > 1e-9 && segMoved <= 1e-9) {
        // 沿当前线段推进了非零标量距离，坐标却因浮点 ULP 精度坍缩回前采样点（如 2**56 + 4 === 2**56）→ 安全中止
        return { points: out, aborted: true };
      }
      segPrevX = nx;
      segPrevY = ny;
      segPrevPos = pos;

      const prevOut = out[out.length - 1];
      if (Math.hypot(nx - prevOut.x, ny - prevOut.y) > 1e-9) {
        if (out.length >= budget) {
          return { points: out, aborted: true };
        }
        out.push({ x: nx, y: ny });
      }
      const nextPos = pos + step;
      if (!Number.isFinite(nextPos) || nextPos <= pos) {
        return { points: out, aborted: true };
      }
      pos = nextPos;
    }
    carry = segLen - (pos - step);
    if (carry < 0) carry = 0;
    if (carry > step) carry = step;
  }
  const last = points[points.length - 1];
  const tail = out[out.length - 1];
  if (Math.hypot(last.x - tail.x, last.y - tail.y) > 1e-6) {
    if (out.length >= budget) {
      return { points: out, aborted: true };
    }
    out.push({ x: last.x, y: last.y });
  }
  return { points: out, aborted: false };
}

/** 等距线性重采样兼容封装 */
export function resampleStroke(
  points: readonly SketchPoint[],
  step: number,
  maxPoints = MAX_RESAMPLED_POINTS,
): SketchPoint[] {
  return resampleStrokeSafe(points, step, maxPoints).points;
}

interface BBox {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  width: number;
  height: number;
  diag: number;
}

function getBBox(points: readonly SketchPoint[]): BBox {
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
  }
  const width = Math.max(0, maxX - minX);
  const height = Math.max(0, maxY - minY);
  return { minX, minY, maxX, maxY, width, height, diag: Math.hypot(width, height) };
}

function isPointInsideRect(
  p: SketchPoint,
  x: number,
  y: number,
  w: number,
  h: number,
  margin = 0,
): boolean {
  return p.x >= x - margin && p.x <= x + w + margin && p.y >= y - margin && p.y <= y + h + margin;
}

/** 按节点真实几何轮廓判定命中（decision 菱形、terminator 胶囊/跑道圆、process 矩形） */
function isPointInsideNodeShape(p: SketchPoint, node: SketchNode): boolean {
  if (node.width <= 0 || node.height <= 0) return false;
  if (!isPointInsideRect(p, node.x, node.y, node.width, node.height, 0)) return false;
  if (node.type === 'decision') {
    const cx = node.x + node.width / 2;
    const cy = node.y + node.height / 2;
    const rx = node.width / 2;
    const ry = node.height / 2;
    return Math.abs(p.x - cx) / rx + Math.abs(p.y - cy) / ry <= 1 + 1e-6;
  }
  if (node.type === 'terminator') {
    const r = Math.min(node.width, node.height) / 2;
    if (node.width >= node.height) {
      const qx = Math.max(node.x + r, Math.min(node.x + node.width - r, p.x));
      const qy = node.y + r;
      return Math.hypot(p.x - qx, p.y - qy) <= r + 1e-6;
    }
    const qx = node.x + r;
    const qy = Math.max(node.y + r, Math.min(node.y + node.height - r, p.y));
    return Math.hypot(p.x - qx, p.y - qy) <= r + 1e-6;
  }
  return true;
}

function findInterNodeConnector(
  resampled: readonly SketchPoint[],
  closed: boolean,
  nodes: readonly SketchNode[],
  snapMargin: number,
): { srcNode: SketchNode; tgtNode: SketchNode } | null {
  if (closed || resampled.length < 2) return null;
  const srcNode = findSnapNode(resampled[0], nodes, snapMargin);
  const tgtNode = findSnapNode(resampled[resampled.length - 1], nodes, snapMargin);
  if (srcNode && tgtNode && srcNode.id !== tgtNode.id) {
    return { srcNode, tgtNode };
  }
  return null;
}

function pointOutsideDistanceFromRect(p: SketchPoint, node: SketchNode): number {
  const dx = p.x < node.x ? node.x - p.x : p.x > node.x + node.width ? p.x - (node.x + node.width) : 0;
  const dy = p.y < node.y ? node.y - p.y : p.y > node.y + node.height ? p.y - (node.y + node.height) : 0;
  return Math.hypot(dx, dy);
}

function normalizeAngle180(dx: number, dy: number): number {
  let deg = (Math.atan2(dy, dx) * 180) / Math.PI;
  if (deg < 0) deg += 180;
  if (deg >= 180) deg -= 180;
  return deg;
}

function classifySlantRange(deg: number): SlashSlant | null {
  if (deg >= 20 && deg <= 70) return 'pos';
  if (deg >= 110 && deg <= 160) return 'neg';
  return null;
}

function getStraightness(points: readonly SketchPoint[]): {
  chordLen: number;
  pathLen: number;
  straightness: number;
  dx: number;
  dy: number;
} {
  if (points.length < 2) {
    return { chordLen: 0, pathLen: 0, straightness: 0, dx: 0, dy: 0 };
  }
  const first = points[0];
  const last = points[points.length - 1];
  const dx = last.x - first.x;
  const dy = last.y - first.y;
  const chordLen = Math.hypot(dx, dy);
  const pathLen = computePathLength(points);
  const straightness = pathLen > 1e-6 ? chordLen / pathLen : 0;
  return { chordLen, pathLen, straightness, dx, dy };
}

/** 连线目标斜杠资格：世界绝对角度落入 [20°, 70°] 或 [110°, 160°] */
export function isValidEdgeSlash(resampled: readonly SketchPoint[]): SlashSlant | null {
  const { straightness, dx, dy } = getStraightness(resampled);
  if (straightness < 0.85) return null;
  const absDeg = normalizeAngle180(dx, dy);
  return classifySlantRange(absDeg);
}

/** 节点目标斜杠资格（Claude R3 闭环）：先排水平/竖直（[10°,80°]/[100°,170°]），再按节点宽高归一化角度判 [20°,70°]/[110°,160°] */
export function isValidNodeSlash(
  resampled: readonly SketchPoint[],
  node: Pick<SketchNode, 'width' | 'height'>,
): SlashSlant | null {
  const { straightness, dx, dy } = getStraightness(resampled);
  if (straightness < 0.85) return null;
  const absDeg = normalizeAngle180(dx, dy);
  const notAxisAligned = (absDeg >= 10 && absDeg <= 80) || (absDeg >= 100 && absDeg <= 170);
  if (!notAxisAligned) return null;
  const normDeg = normalizeAngle180(dx / Math.max(1, node.width), dy / Math.max(1, node.height));
  return classifySlantRange(normDeg);
}

function segmentIntersectsRect(
  a: SketchPoint,
  b: SketchPoint,
  rx: number,
  ry: number,
  rw: number,
  rh: number,
): boolean {
  if (isPointInsideRect(a, rx, ry, rw, rh) || isPointInsideRect(b, rx, ry, rw, rh)) {
    return true;
  }
  const tl = { x: rx, y: ry };
  const tr = { x: rx + rw, y: ry };
  const br = { x: rx + rw, y: ry + rh };
  const bl = { x: rx, y: ry + rh };
  return (
    segmentsIntersect(a, b, tl, tr) !== null ||
    segmentsIntersect(a, b, tr, br) !== null ||
    segmentsIntersect(a, b, br, bl) !== null ||
    segmentsIntersect(a, b, bl, tl) !== null
  );
}

function getNodeCenterBox(node: SketchNode): { x: number; y: number; w: number; h: number } {
  return {
    x: node.x + node.width * 0.2,
    y: node.y + node.height * 0.2,
    w: node.width * 0.6,
    h: node.height * 0.6,
  };
}

function getNodeDiag(node: SketchNode): number {
  return Math.hypot(node.width, node.height);
}

function meetsNodeSlashGeometry(
  resampled: readonly SketchPoint[],
  node: SketchNode,
  zoom: number,
): SlashSlant | null {
  const slant = isValidNodeSlash(resampled, node);
  if (!slant) return null;
  const first = resampled[0];
  const last = resampled[resampled.length - 1];
  const chordLen = Math.hypot(last.x - first.x, last.y - first.y);
  const diag = getNodeDiag(node);
  const minLen = Math.max(Math.min(node.width, node.height) * 0.85, diag * 0.65);
  if (chordLen < minLen) return null;

  const breakoutMargin = Math.max(12, 10 / zoom);
  const startOut = pointOutsideDistanceFromRect(first, node);
  const endOut = pointOutsideDistanceFromRect(last, node);
  if (Math.max(startOut, endOut) < breakoutMargin) return null;

  const centerBox = getNodeCenterBox(node);
  if (!segmentIntersectsRect(first, last, centerBox.x, centerBox.y, centerBox.w, centerBox.h)) {
    return null;
  }
  return slant;
}

function findNodeContainingInBoxWriting(
  resampled: readonly SketchPoint[],
  nodes: readonly SketchNode[],
): SketchNode | null {
  if (resampled.length === 0) return null;
  const first = resampled[0];
  const last = resampled[resampled.length - 1];
  // 从顶层（数组末尾）向下遍历，确保重叠节点优先归属顶层
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i];
    if (!isPointInsideRect(first, node.x, node.y, node.width, node.height, 0)) continue;
    if (!isPointInsideRect(last, node.x, node.y, node.width, node.height, 0)) continue;
    let insideCount = 0;
    for (const p of resampled) {
      if (isPointInsideRect(p, node.x, node.y, node.width, node.height, 0)) {
        insideCount++;
      }
    }
    if (insideCount / resampled.length >= 0.9) {
      return node;
    }
  }
  return null;
}

function findSnapNode(
  pt: SketchPoint,
  nodes: readonly SketchNode[],
  margin: number,
): SketchNode | null {
  // 阶段 1：先逆序扫描严格内部（margin = 0），命中即归属该节点（避免邻节点外扩热区抢占内部起笔）
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i];
    if (isPointInsideRect(pt, node.x, node.y, node.width, node.height, 0)) {
      return node;
    }
  }
  if (margin <= 0) return null;
  // 阶段 2：在外扩热区内选距实际边界最近者，并列取顶层（数组索引更大）
  let best: { node: SketchNode; dist: number; idx: number } | null = null;
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (!isPointInsideRect(pt, node.x, node.y, node.width, node.height, margin)) continue;
    const dist = pointOutsideDistanceFromRect(pt, node);
    if (
      !best ||
      dist < best.dist - 1e-6 ||
      (Math.abs(dist - best.dist) <= 1e-6 && i > best.idx)
    ) {
      best = { node, dist, idx: i };
    }
  }
  return best ? best.node : null;
}

function chooseEdgeSides(
  src: SketchNode,
  tgt: SketchNode,
): { sourceSide: SketchSide; targetSide: SketchSide } {
  const sx = src.x + src.width / 2;
  const sy = src.y + src.height / 2;
  const tx = tgt.x + tgt.width / 2;
  const ty = tgt.y + tgt.height / 2;
  const dx = tx - sx;
  const dy = ty - sy;
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0
      ? { sourceSide: 'right', targetSide: 'left' }
      : { sourceSide: 'left', targetSide: 'right' };
  }
  return dy >= 0
    ? { sourceSide: 'bottom', targetSide: 'top' }
    : { sourceSide: 'top', targetSide: 'bottom' };
}

function countReversals(
  simplified: readonly SketchPoint[],
  minSegLen: number,
): { count: number; vertices: SketchPoint[] } {
  // 合并过短抖动段后再统计折返角 >= 110°（即 cos(theta) <= cos(110°)）
  const filtered: SketchPoint[] = [];
  for (const p of simplified) {
    if (filtered.length === 0) {
      filtered.push(p);
      continue;
    }
    const prev = filtered[filtered.length - 1];
    if (Math.hypot(p.x - prev.x, p.y - prev.y) >= minSegLen) {
      filtered.push(p);
    }
  }
  const cosThreshold = Math.cos((110 * Math.PI) / 180);
  const vertices: SketchPoint[] = [];
  for (let i = 1; i < filtered.length - 1; i++) {
    const a = filtered[i - 1];
    const b = filtered[i];
    const c = filtered[i + 1];
    const ux = b.x - a.x;
    const uy = b.y - a.y;
    const vx = c.x - b.x;
    const vy = c.y - b.y;
    const uLen = Math.hypot(ux, uy);
    const vLen = Math.hypot(vx, vy);
    if (uLen < minSegLen || vLen < minSegLen) continue;
    const cosAngle = (ux * vx + uy * vy) / (uLen * vLen);
    if (cosAngle <= cosThreshold) {
      vertices.push(b);
    }
  }
  return { count: vertices.length, vertices };
}

function hasSelfIntersectionLoop(points: readonly SketchPoint[]): boolean {
  if (points.length < 5) return false;
  // 先有界降采样至 <= 160 点，防止超长未闭合笔迹触发二次方卡顿
  let pts: readonly SketchPoint[] = points;
  if (pts.length > MAX_SELF_INTERSECT_POINTS) {
    const capped: SketchPoint[] = [];
    const lastIdx = pts.length - 1;
    for (let i = 0; i < MAX_SELF_INTERSECT_POINTS; i++) {
      capped.push(pts[Math.round((i * lastIdx) / (MAX_SELF_INTERSECT_POINTS - 1))]);
    }
    pts = capped;
  }
  for (let i = 0; i < pts.length - 3; i++) {
    for (let j = i + 2; j < pts.length - 1; j++) {
      if (i === 0 && j === pts.length - 2) continue;
      if (segmentsIntersect(pts[i], pts[i + 1], pts[j], pts[j + 1])) {
        return true;
      }
    }
  }
  return false;
}

function isClosedStroke(resampled: readonly SketchPoint[], bbox: BBox, zoom: number): boolean {
  const minDim = Math.max(36 / zoom, 28);
  if (bbox.width < minDim || bbox.height < minDim) return false;
  const first = resampled[0];
  const last = resampled[resampled.length - 1];
  const closeTol = Math.max(36 / zoom, bbox.diag * 0.25);
  if (Math.hypot(last.x - first.x, last.y - first.y) <= closeTol) return true;
  return hasSelfIntersectionLoop(resampled);
}

function polygonArea(ring: readonly SketchPoint[]): number {
  if (ring.length < 3) return 0;
  let sum = 0;
  for (let i = 0; i < ring.length; i++) {
    const a = ring[i];
    const b = ring[(i + 1) % ring.length];
    sum += a.x * b.y - b.x * a.y;
  }
  return Math.abs(sum) / 2;
}

function isConvexQuad(pts: readonly SketchPoint[]): boolean {
  if (pts.length !== 4) return false;
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % 4];
    const c = pts[(i + 2) % 4];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cross) < 1e-6) return false;
    const curSign = cross > 0 ? 1 : -1;
    if (sign === 0) sign = curSign;
    else if (sign !== curSign) return false;
  }
  return true;
}

function extractClosedVertices(simplified: readonly SketchPoint[], closeTol: number): SketchPoint[] {
  const verts = simplified.slice();
  if (verts.length >= 2) {
    const first = verts[0];
    const last = verts[verts.length - 1];
    if (Math.hypot(last.x - first.x, last.y - first.y) <= closeTol) {
      verts.pop();
    }
  }
  // 合并共线或几乎 180° 的冗余顶点，保留真实拐角
  const merged: SketchPoint[] = [];
  for (let i = 0; i < verts.length; i++) {
    const prev = verts[(i - 1 + verts.length) % verts.length];
    const curr = verts[i];
    const next = verts[(i + 1) % verts.length];
    const ux = curr.x - prev.x;
    const uy = curr.y - prev.y;
    const vx = next.x - curr.x;
    const vy = next.y - curr.y;
    const uLen = Math.hypot(ux, uy);
    const vLen = Math.hypot(vx, vy);
    if (uLen < 1e-6 || vLen < 1e-6) continue;
    const cosAngle = (ux * vx + uy * vy) / (uLen * vLen);
    // 拐角 >= 20° 保留
    if (cosAngle < Math.cos((20 * Math.PI) / 180)) {
      merged.push(curr);
    }
  }
  return merged;
}

/**
 * 对 5–10 顶点的闭合环做最小面积损失逐点归约（Visvalingam-Whyatt），
 * 消除手绘起止抖动、微折角与略圆角产生的多余顶点，提取 4 个主导角点供后续直边贴合校验。
 */
function reduceRingToQuad(ring: readonly SketchPoint[]): SketchPoint[] | null {
  if (ring.length < 4 || ring.length > 10) return null;
  if (ring.length === 4) return ring.slice();
  const pts = ring.slice();
  while (pts.length > 4) {
    let minIdx = -1;
    let minArea = Number.POSITIVE_INFINITY;
    for (let i = 0; i < pts.length; i++) {
      const prev = pts[(i - 1 + pts.length) % pts.length];
      const curr = pts[i];
      const next = pts[(i + 1) % pts.length];
      const triArea = Math.abs(
        (curr.x - prev.x) * (next.y - prev.y) - (curr.y - prev.y) * (next.x - prev.x),
      );
      if (triArea < minArea) {
        minArea = triArea;
        minIdx = i;
      }
    }
    if (minIdx < 0) break;
    pts.splice(minIdx, 1);
  }
  return pts.length === 4 ? pts : null;
}

function meanDistanceToPolygonEdges(
  points: readonly SketchPoint[],
  poly: readonly SketchPoint[],
): number {
  let total = 0;
  for (const p of points) {
    let minD = Number.POSITIVE_INFINITY;
    for (let i = 0; i < poly.length; i++) {
      const d = distancePointToSegment(p, poly[i], poly[(i + 1) % poly.length]);
      if (d < minD) minD = d;
    }
    total += minD;
  }
  return total / Math.max(1, points.length);
}

function classifyClosedShape(
  resampled: readonly SketchPoint[],
  simplified: readonly SketchPoint[],
  bbox: BBox,
  zoom: number,
): SketchNodeType | null {
  const bboxArea = bbox.width * bbox.height;
  if (bboxArea <= 1e-6) return null;
  const closeTol = Math.max(36 / zoom, bbox.diag * 0.25);
  const ring = extractClosedVertices(simplified, closeTol);
  const polyArea = polygonArea(ring.length >= 3 ? ring : resampled);
  const fillRatio = polyArea / bboxArea;
  const aspect = bbox.width / bbox.height;

  // 归一化径向变异系数：椭圆/圆的归一化半径恒近 1（低方差 < 0.085），菱形/矩形四角与边中点半径差异显著
  const cx = (bbox.minX + bbox.maxX) / 2;
  const cy = (bbox.minY + bbox.maxY) / 2;
  const rx = Math.max(1, bbox.width / 2);
  const ry = Math.max(1, bbox.height / 2);
  const radii: number[] = [];
  for (const p of resampled) {
    radii.push(Math.hypot((p.x - cx) / rx, (p.y - cy) / ry));
  }
  const meanR = radii.reduce((a, b) => a + b, 0) / Math.max(1, radii.length);
  const varR =
    radii.reduce((acc, r) => acc + (r - meanR) * (r - meanR), 0) / Math.max(1, radii.length);
  const radialCV = meanR > 1e-6 ? Math.sqrt(varR) / meanR : 1;

  // 提取候选主导四边形（兼容手绘首尾接缝抖动或微圆角产生的 5–10 顶点，随后必须通过原始点四边贴合校验）
  const quad = reduceRingToQuad(ring);
  const hasConvexQuad = quad !== null && isConvexQuad(quad);
  const quadFillRatio = hasConvexQuad ? polygonArea(quad) / bboxArea : 0;

  // 检查是否为 4 顶点的轴对齐矩形（须排除高置信度圆形 radialCV < 0.085，并核对原始点到四边贴合度）
  let isAxisAlignedQuad = false;
  if (radialCV >= 0.085 && hasConvexQuad) {
    isAxisAlignedQuad = true;
    for (let i = 0; i < 4; i++) {
      const a = quad[i];
      const b = quad[(i + 1) % 4];
      const deg = normalizeAngle180(b.x - a.x, b.y - a.y);
      const distToAxis = Math.min(deg, Math.abs(deg - 90), Math.abs(deg - 180));
      if (distToAxis > 22) {
        isAxisAlignedQuad = false;
        break;
      }
    }
    if (isAxisAlignedQuad) {
      const meanRectEdgeDist = meanDistanceToPolygonEdges(resampled, quad);
      if (meanRectEdgeDist > Math.max(4 / zoom, bbox.diag * 0.06)) {
        isAxisAlignedQuad = false;
      }
    }
  }

  // 1. 菱形（decision）：在宽高归一化坐标系下判 45°/135° 斜边，兼容手绘宽扁菱形、轻微偏斜及首尾微抖动，
  //    同时以 radialCV >= 0.085、fillRatio 区间与原始重采样点四边贴合度严格排除圆/椭圆与矩形
  if (
    radialCV >= 0.085 &&
    !isAxisAlignedQuad &&
    hasConvexQuad &&
    quadFillRatio >= 0.34 &&
    quadFillRatio <= 0.66
  ) {
    let allDiagonalNorm = true;
    for (let i = 0; i < 4; i++) {
      const a = quad[i];
      const b = quad[(i + 1) % 4];
      const degNorm = normalizeAngle180((b.x - a.x) / rx, (b.y - a.y) / ry);
      const distTo45Norm = Math.min(Math.abs(degNorm - 45), Math.abs(degNorm - 135));
      if (distTo45Norm > 28) {
        allDiagonalNorm = false;
        break;
      }
    }
    if (allDiagonalNorm) {
      const meanEdgeDist = meanDistanceToPolygonEdges(resampled, quad);
      if (meanEdgeDist <= Math.max(4.5 / zoom, bbox.diag * 0.065)) {
        return 'decision';
      }
    }
  }

  // 2. 椭圆 / 胶囊（terminator）：覆盖小圆与宽胶囊（aspect >= 2.0 面积比可达 0.90–0.94 且多弧顶点 >= 6）
  if (aspect >= 0.35 && aspect <= 3.5 && !isAxisAlignedQuad) {
    const looksRound = radialCV < 0.085;
    const looksEllipse = fillRatio >= 0.68 && fillRatio <= 0.88 && ring.length >= 5;
    const looksCapsule = fillRatio >= 0.68 && fillRatio <= 0.95 && ring.length >= 6;
    if (looksRound || looksEllipse || looksCapsule) {
      return 'terminator';
    }
  }

  // 3. 矩形（process）
  if (isAxisAlignedQuad || fillRatio >= 0.65) {
    return 'process';
  }

  return null;
}

function buildClampedNodeBounds(
  bbox: BBox,
  nodeType: SketchNodeType,
): { x: number; y: number; width: number; height: number } {
  const minSize = SKETCH_MIN_NODE_SIZE[nodeType];
  const width = roundCoord(Math.max(bbox.width, minSize.width));
  const height = roundCoord(Math.max(bbox.height, minSize.height));
  const cx = (bbox.minX + bbox.maxX) / 2;
  const cy = (bbox.minY + bbox.maxY) / 2;
  return {
    x: roundCoord(cx - width / 2),
    y: roundCoord(cy - height / 2),
    width,
    height,
  };
}

function buildEdgePolylines(
  nodes: readonly SketchNode[],
  edges: readonly SketchEdge[],
): Map<string, { samples: SketchPoint[]; midpoint: SketchPoint }> {
  const nodeMap = new Map<string, SketchNode>();
  for (const n of nodes) nodeMap.set(n.id, n);
  const out = new Map<string, { samples: SketchPoint[]; midpoint: SketchPoint }>();
  for (const e of edges) {
    const src = nodeMap.get(e.sourceId);
    const tgt = nodeMap.get(e.targetId);
    if (!src || !tgt) continue;
    const geom = computeEdgeGeometry(src, tgt, e.sourceSide, e.targetSide);
    out.set(e.id, { samples: geom.samples, midpoint: geom.midpoint });
  }
  return out;
}

/** 第二笔 pointerdown 时接管未过期的 pendingSlash（统一单调时钟闭区间 <= 500ms） */
export function claimPendingSlashOnDown(
  pending: PendingSlash | null,
  downAtMs: number,
): { pending: PendingSlash | null; flushedStroke: SketchStroke | null } {
  if (!pending) return { pending: null, flushedStroke: null };
  if (downAtMs - pending.upAtMs <= SLASH_WINDOW_MS) {
    return { pending: { ...pending, claimed: true }, flushedStroke: null };
  }
  return { pending: null, flushedStroke: pending.stroke };
}

/** 定时器回调仲裁（仅在严格超过 500ms 时冲刷；t <= 500ms 早醒重挂，避免 500ms 整竞态） */
export function handlePendingSlashTimeout(
  pending: PendingSlash | null,
  timerSlashId: number,
  nowMs: number,
): PendingTimeoutAction {
  if (!pending || pending.slashId !== timerSlashId || pending.claimed) {
    return { action: 'ignore', pending, flushedStroke: null };
  }
  const elapsed = nowMs - pending.upAtMs;
  if (elapsed <= SLASH_WINDOW_MS) {
    return {
      action: 'reschedule',
      delayMs: Math.max(1, Math.ceil(SLASH_TIMER_DELAY_MS - elapsed)),
      pending,
      flushedStroke: null,
    };
  }
  return { action: 'flush', pending: null, flushedStroke: pending.stroke };
}

export function flushPendingSlash(pending: PendingSlash | null): {
  pending: null;
  flushedStroke: SketchStroke | null;
} {
  return { pending: null, flushedStroke: pending ? pending.stroke : null };
}

export function discardPendingSlash(): {
  pending: null;
  flushedStroke: null;
} {
  return { pending: null, flushedStroke: null };
}

/** 主纯函数几何识别流水线（Priority 1–7 严格确定性仲裁） */
export function recognizeStroke(input: RecognizeInput): RecognizeResult {
  const zoom = clampZoom(input.zoom);
  const color = input.color ?? DEFAULT_STROKE_COLOR;
  const width = input.width ?? DEFAULT_STROKE_WIDTH;
  const makeStrokeId = input.nextStrokeId ?? newStrokeId;
  const makeSlashId = input.nextSlashId ?? defaultNextSlashId;

  // 先核对传入 pendingSlash 是否过期（定时器延迟派发但新笔已超 500ms）
  let activePending: PendingSlash | null = input.pendingSlash;
  let flushedStroke: SketchStroke | null = null;
  if (activePending && !activePending.claimed) {
    if (input.strokeDownAtMs - activePending.upAtMs > SLASH_WINDOW_MS) {
      flushedStroke = activePending.stroke;
      activePending = null;
    }
  }

  const rawPoints = input.rawPoints.filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
  const strokeObj: SketchStroke = {
    id: makeStrokeId(),
    points: rawPoints.map((p) => ({ x: roundCoord(p.x), y: roundCoord(p.y) })),
    color,
    width,
  };

  if (rawPoints.length === 0) {
    if (activePending) {
      flushedStroke = activePending.stroke;
    }
    return { kind: 'free_stroke', stroke: strokeObj, flushedStroke };
  }

  // R4：单点笔迹（如框内标点/汉字点画）同样先走框内手写保护，与同坐标双点保持一致
  if (rawPoints.length === 1) {
    const singleInBox = findNodeContainingInBoxWriting(rawPoints, input.nodes);
    if (activePending) {
      flushedStroke = activePending.stroke;
    }
    if (singleInBox) {
      return {
        kind: 'node_ink',
        nodeId: singleInBox.id,
        localStroke: {
          id: strokeObj.id,
          points: strokeObj.points.map((p) => ({
            x: roundCoord(p.x - singleInBox.x),
            y: roundCoord(p.y - singleInBox.y),
          })),
          color,
          width,
        },
        flushedStroke,
      };
    }
    return { kind: 'free_stroke', stroke: strokeObj, flushedStroke };
  }

  const step = 4 / zoom;
  const resampledOutcome = resampleStrokeSafe(rawPoints, step);
  if (resampledOutcome.aborted || resampledOutcome.points.length === 0) {
    // R1：超大浮点坐标无法推进或超重采样预算时安全降级为自由墨迹，绝不卡死
    if (activePending) {
      flushedStroke = activePending.stroke;
    }
    return { kind: 'free_stroke', stroke: strokeObj, flushedStroke };
  }
  const resampled = resampledOutcome.points;
  const bbox = getBBox(resampled);
  const dpEps = Math.max(6 / zoom, bbox.diag * 0.04);
  const simplified = simplifyDouglasPeucker(resampled, dpEps);

  // =========================================================================
  // Priority 1：全体节点「框内手写保护」（绝对优先于所有删除与连线，含重叠节点！）
  // =========================================================================
  const inBoxNode = findNodeContainingInBoxWriting(resampled, input.nodes);
  if (inBoxNode) {
    if (activePending) {
      flushedStroke = activePending.stroke;
    }
    const localStroke: SketchStroke = {
      id: strokeObj.id,
      points: strokeObj.points.map((p) => ({
        x: roundCoord(p.x - inBoxNode.x),
        y: roundCoord(p.y - inBoxNode.y),
      })),
      color,
      width,
    };
    return {
      kind: 'node_ink',
      nodeId: inBoxNode.id,
      localStroke,
      flushedStroke,
    };
  }

  const edgePolylines = buildEdgePolylines(input.nodes, input.edges);

  const snapMargin = 22 / zoom;
  const closed = isClosedStroke(resampled, bbox, zoom);
  const connectorCandidate = findInterNodeConnector(resampled, closed, input.nodes, snapMargin);

  // =========================================================================
  // Priority 2：补完已接管的 pendingSlash（双笔 × 删除）
  // =========================================================================
  if (activePending) {
    const p1Start = activePending.stroke.points[0];
    const p1End = activePending.stroke.points[activePending.stroke.points.length - 1];
    const p2Start = resampled[0];
    const p2End = resampled[resampled.length - 1];
    const inter =
      p1Start && p1End ? segmentsIntersect(p1Start, p1End, p2Start, p2End) : null;

    if (activePending.targetKind === 'node') {
      // 二审 R2：若第二笔本身构成有效跨节点连线（含重复边），绝不抢先误删途经节点
      const targetNode = input.nodes.find((n) => n.id === activePending?.targetId);
      if (!connectorCandidate && targetNode && inter) {
        const slant2 = meetsNodeSlashGeometry(resampled, targetNode, zoom);
        const centerBox = getNodeCenterBox(targetNode);
        if (
          slant2 &&
          slant2 !== activePending.slant &&
          isPointInsideRect(inter, centerBox.x, centerBox.y, centerBox.w, centerBox.h)
        ) {
          return {
            kind: 'delete_node',
            targetId: targetNode.id,
            flushedStroke: null,
          };
        }
      }
    } else if (activePending.targetKind === 'edge') {
      // R3：第二笔同样须避开节点吸附热区（与首笔资格一致），防止节点间连线误删被穿过的已有连线
      const startNearNode = findSnapNode(p2Start, input.nodes, snapMargin) !== null;
      const endNearNode = findSnapNode(p2End, input.nodes, snapMargin) !== null;
      const targetPoly = edgePolylines.get(activePending.targetId);
      const chordLen = Math.hypot(p2End.x - p2Start.x, p2End.y - p2Start.y);
      if (!startNearNode && !endNearNode && targetPoly && inter && chordLen >= 48 / zoom) {
        const slant2 = isValidEdgeSlash(resampled);
        if (
          slant2 &&
          slant2 !== activePending.slant &&
          distancePointToPolyline(inter, targetPoly.samples) <= 20 / zoom
        ) {
          return {
            kind: 'delete_edge',
            targetId: activePending.targetId,
            flushedStroke: null,
          };
        }
      }
    }

    // 未构成 ×：同步冲刷首笔为 free_stroke，继续对当前笔执行 Priority 3–7
    flushedStroke = activePending.stroke;
    activePending = null;
  }

  // =========================================================================
  // Priority 3：节点间有效连线（优先于途经第三节点的删除首笔）
  // =========================================================================
  if (connectorCandidate) {
    const { srcNode, tgtNode } = connectorCandidate;
    const dup = input.edges.some((e) => e.sourceId === srcNode.id && e.targetId === tgtNode.id);
    if (dup) {
      return { kind: 'noop_duplicate_edge', flushedStroke };
    }
    const { sourceSide, targetSide } = chooseEdgeSides(srcNode, tgtNode);
    return {
      kind: 'add_edge',
      sourceId: srcNode.id,
      targetId: tgtNode.id,
      sourceSide,
      targetSide,
      flushedStroke,
    };
  }

  // =========================================================================
  // Priority 4：单笔反复往返涂抹删除（>= 3 次有效折返即 >= 4 段；普通 3 段 Z 不触发）
  // =========================================================================
  const { count: reversals, vertices: reversalVerts } = countReversals(simplified, 12 / zoom);
  if (reversals >= 3) {
    const totalPathLen = computePathLength(resampled);
    const nodeExpand = 10 / zoom;
    let bestNode: { id: string; hits: number; idx: number } | null = null;
    for (let i = 0; i < input.nodes.length; i++) {
      const node = input.nodes[i];
      const diag = getNodeDiag(node);
      if (totalPathLen < Math.max(90 / zoom, diag * 1.1)) continue;
      if (bbox.width < node.width * 0.65 && bbox.height < node.height * 0.65) continue;

      let hitExpand = 0;
      let insideActual = 0;
      let outsideActual = 0;
      for (const p of resampled) {
        if (isPointInsideRect(p, node.x, node.y, node.width, node.height, nodeExpand)) {
          hitExpand++;
        }
        if (isPointInsideNodeShape(p, node)) {
          insideActual++;
        } else {
          outsideActual++;
        }
      }
      const hitRatio = hitExpand / resampled.length;
      const insideRatio = insideActual / resampled.length;
      const outRatio = outsideActual / resampled.length;
      const outReversals = reversalVerts.filter((v) => !isPointInsideNodeShape(v, node)).length;
      // R2 + 二审 R1：按节点真实轮廓（菱形/胶囊/矩形）要求 insideRatio >= 0.25，杜绝轮廓外空白涂抹误删节点
      if (hitRatio >= 0.5 && insideRatio >= 0.25 && (outRatio >= 0.15 || outReversals >= 2)) {
        if (
          !bestNode ||
          hitExpand > bestNode.hits ||
          (hitExpand === bestNode.hits && i > bestNode.idx)
        ) {
          bestNode = { id: node.id, hits: hitExpand, idx: i };
        }
      }
    }
    if (bestNode) {
      return { kind: 'delete_node', targetId: bestNode.id, flushedStroke };
    }

    if (totalPathLen >= 60 / zoom) {
      const edgeHitTol = 16 / zoom;
      let bestEdge: { id: string; hits: number; idx: number } | null = null;
      for (let i = 0; i < input.edges.length; i++) {
        const edge = input.edges[i];
        const poly = edgePolylines.get(edge.id);
        if (!poly) continue;
        let hits = 0;
        for (const p of resampled) {
          if (distancePointToPolyline(p, poly.samples) <= edgeHitTol) {
            hits++;
          }
        }
        if (hits / resampled.length >= 0.6) {
          if (
            !bestEdge ||
            hits > bestEdge.hits ||
            (hits === bestEdge.hits && i > bestEdge.idx)
          ) {
            bestEdge = { id: edge.id, hits, idx: i };
          }
        }
      }
      if (bestEdge) {
        return { kind: 'delete_edge', targetId: bestEdge.id, flushedStroke };
      }
    }
  }

  // =========================================================================
  // Priority 5：双笔 × 首笔挂起（节点优先于连线）
  // =========================================================================
  const strokeMid: SketchPoint = {
    x: (resampled[0].x + resampled[resampled.length - 1].x) / 2,
    y: (resampled[0].y + resampled[resampled.length - 1].y) / 2,
  };
  let bestNodeSlash: {
    id: string;
    slant: SlashSlant;
    dist: number;
    idx: number;
  } | null = null;
  for (let i = 0; i < input.nodes.length; i++) {
    const node = input.nodes[i];
    const slant = meetsNodeSlashGeometry(resampled, node, zoom);
    if (!slant) continue;
    const cx = node.x + node.width / 2;
    const cy = node.y + node.height / 2;
    const dist = Math.hypot(strokeMid.x - cx, strokeMid.y - cy);
    if (
      !bestNodeSlash ||
      dist < bestNodeSlash.dist - 1e-6 ||
      (Math.abs(dist - bestNodeSlash.dist) <= 1e-6 && i > bestNodeSlash.idx)
    ) {
      bestNodeSlash = { id: node.id, slant, dist, idx: i };
    }
  }
  if (bestNodeSlash) {
    return {
      kind: 'pending_slash',
      pending: {
        slashId: makeSlashId(),
        targetKind: 'node',
        targetId: bestNodeSlash.id,
        slant: bestNodeSlash.slant,
        stroke: strokeObj,
        upAtMs: input.strokeUpAtMs,
        claimed: false,
      },
      flushedStroke,
    };
  }

  const edgeSlant = isValidEdgeSlash(resampled);
  if (edgeSlant) {
    const first = resampled[0];
    const last = resampled[resampled.length - 1];
    const chordLen = Math.hypot(last.x - first.x, last.y - first.y);
    const startNearNode = findSnapNode(first, input.nodes, snapMargin) !== null;
    const endNearNode = findSnapNode(last, input.nodes, snapMargin) !== null;
    if (chordLen >= 48 / zoom && !startNearNode && !endNearNode) {
      const edgeTol = 16 / zoom;
      let bestEdgeSlash: { id: string; dist: number; idx: number } | null = null;
      for (let i = 0; i < input.edges.length; i++) {
        const edge = input.edges[i];
        const poly = edgePolylines.get(edge.id);
        if (!poly) continue;
        if (distanceSegmentToPolyline(first, last, poly.samples) <= edgeTol) {
          const dist = Math.hypot(strokeMid.x - poly.midpoint.x, strokeMid.y - poly.midpoint.y);
          if (
            !bestEdgeSlash ||
            dist < bestEdgeSlash.dist - 1e-6 ||
            (Math.abs(dist - bestEdgeSlash.dist) <= 1e-6 && i > bestEdgeSlash.idx)
          ) {
            bestEdgeSlash = { id: edge.id, dist, idx: i };
          }
        }
      }
      if (bestEdgeSlash) {
        return {
          kind: 'pending_slash',
          pending: {
            slashId: makeSlashId(),
            targetKind: 'edge',
            targetId: bestEdgeSlash.id,
            slant: edgeSlant,
            stroke: strokeObj,
            upAtMs: input.strokeUpAtMs,
            claimed: false,
          },
          flushedStroke,
        };
      }
    }
  }

  // =========================================================================
  // Priority 6：闭合图形 → 标准节点
  // =========================================================================
  if (closed) {
    const nodeType = classifyClosedShape(resampled, simplified, bbox, zoom);
    if (nodeType) {
      let subType: SketchTerminatorSubType | undefined;
      if (nodeType === 'terminator') {
        const hasStart = input.nodes.some((n) => n.type === 'terminator' && n.subType === 'start');
        subType = hasStart ? 'end' : 'start';
      }
      const bboxCenter: SketchPoint = {
        x: (bbox.minX + bbox.maxX) / 2,
        y: (bbox.minY + bbox.maxY) / 2,
      };
      const originNode =
        findSnapNode(bboxCenter, input.nodes, 0) ?? findSnapNode(resampled[0], input.nodes, 0);
      return {
        kind: 'add_node',
        nodeType,
        subType,
        bounds: buildClampedNodeBounds(bbox, nodeType),
        rawStroke: strokeObj,
        originNodeId: originNode ? originNode.id : null,
        flushedStroke,
      };
    }
  }

  // =========================================================================
  // Priority 7：兜底不丢笔
  // =========================================================================
  return { kind: 'free_stroke', stroke: strokeObj, flushedStroke };
}

// =============================================================================
// 多笔近邻端点吸合拼环（支持 2–4 笔带少许空隙/微出头手绘矩形、菱形、椭圆）
// =============================================================================

export interface MultiStrokeMatch {
  nodeType: SketchNodeType;
  subType?: SketchTerminatorSubType;
  bounds: { x: number; y: number; width: number; height: number };
  consumedFreeStrokeIds: string[];
  rawStrokes: SketchStroke[];
}

function isSimpleOpenCandidate(stroke: SketchStroke, zoom: number): boolean {
  const validPts = stroke.points.filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
  if (validPts.length < 2) return false;
  const len = computePathLength(validPts);
  if (len < 24 / zoom) return false;
  const bbox = getBBox(validPts);
  if (isClosedStroke(validPts, bbox, zoom)) return false;
  const eps = Math.max(8 / zoom, bbox.diag * 0.08);
  const simp = simplifyDouglasPeucker(validPts, eps);
  // 限制为简单直线/L/U/弧线（<= 5 顶点），避免复杂涂鸦或草书汉字被误拼
  return simp.length <= 5;
}

/** 尝试裁切相邻两笔在角部的轻微出头交叉（如四笔画矩形常见的井字角） */
function findCornerTrim(
  prevPts: readonly SketchPoint[],
  nextPts: readonly SketchPoint[],
  maxGap: number,
): { gap: number; trimPrevIdx: number; trimNextIdx: number; corner: SketchPoint | null } {
  const prevEnd = prevPts[prevPts.length - 1];
  const nextStart = nextPts[0];
  const directGap = Math.hypot(nextStart.x - prevEnd.x, nextStart.y - prevEnd.y);

  // 检查 prev 末尾 35% 与 next 开头 35% 是否存在真实相交（角部微出头）
  const prevStartIdx = Math.max(0, Math.floor((prevPts.length - 1) * 0.65));
  const nextEndIdx = Math.min(nextPts.length - 1, Math.max(1, Math.ceil((nextPts.length - 1) * 0.35)));
  for (let i = prevPts.length - 2; i >= prevStartIdx; i--) {
    for (let j = 0; j < nextEndIdx; j++) {
      const inter = segmentsIntersect(prevPts[i], prevPts[i + 1], nextPts[j], nextPts[j + 1]);
      if (inter) {
        return { gap: 0, trimPrevIdx: i, trimNextIdx: j + 1, corner: inter };
      }
    }
  }

  return {
    gap: directGap <= maxGap ? directGap : Number.POSITIVE_INFINITY,
    trimPrevIdx: prevPts.length - 1,
    trimNextIdx: 0,
    corner: null,
  };
}

function chainStrokesIntoClosedRing(
  strokes: readonly SketchStroke[],
  maxGap: number,
): { ringPoints: SketchPoint[]; maxPairGap: number; totalGap: number } | null {
  const k = strokes.length;
  if (k < 2 || k > 4) return null;

  const oriented: Array<[SketchPoint[], SketchPoint[]]> = strokes.map((s) => {
    const fwd = s.points.filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
    const rev = fwd.slice().reverse();
    return [fwd, rev];
  });
  if (oriented.some(([fwd]) => fwd.length < 2)) return null;

  // 生成其余 k-1 笔的全排列索引
  const restIndices: number[] = [];
  for (let i = 1; i < k; i++) restIndices.push(i);
  const perms: number[][] = [];
  const buildPerms = (arr: number[], l: number) => {
    if (l === arr.length - 1) {
      perms.push(arr.slice());
      return;
    }
    for (let i = l; i < arr.length; i++) {
      [arr[l], arr[i]] = [arr[i], arr[l]];
      buildPerms(arr, l + 1);
      [arr[l], arr[i]] = [arr[i], arr[l]];
    }
  };
  buildPerms(restIndices, 0);

  let best: {
    seq: SketchPoint[][];
    joins: Array<ReturnType<typeof findCornerTrim>>;
    maxPairGap: number;
    totalGap: number;
  } | null = null;

  const dirCombos = 1 << (k - 1);
  for (const perm of perms) {
    for (let mask = 0; mask < dirCombos; mask++) {
      const seq: SketchPoint[][] = [oriented[0][0]];
      for (let i = 0; i < perm.length; i++) {
        const dir = (mask >> i) & 1;
        seq.push(oriented[perm[i]][dir]);
      }

      const joins: Array<ReturnType<typeof findCornerTrim>> = [];
      let maxPairGap = 0;
      let totalGap = 0;
      let ok = true;
      for (let i = 0; i < k; i++) {
        const join = findCornerTrim(seq[i], seq[(i + 1) % k], maxGap);
        if (!Number.isFinite(join.gap)) {
          ok = false;
          break;
        }
        joins.push(join);
        if (join.gap > maxPairGap) maxPairGap = join.gap;
        totalGap += join.gap;
      }
      if (!ok) continue;

      if (
        !best ||
        maxPairGap < best.maxPairGap - 1e-6 ||
        (Math.abs(maxPairGap - best.maxPairGap) <= 1e-6 && totalGap < best.totalGap)
      ) {
        best = { seq, joins, maxPairGap, totalGap };
      }
    }
  }

  if (!best) return null;

  const ringPoints: SketchPoint[] = [];
  for (let i = 0; i < k; i++) {
    const pts = best.seq[i];
    const incoming = best.joins[(i - 1 + k) % k];
    const outgoing = best.joins[i];
    const startIdx = Math.min(incoming.trimNextIdx, pts.length - 1);
    const endIdx = Math.max(startIdx, outgoing.trimPrevIdx);

    if (incoming.corner) {
      ringPoints.push(incoming.corner);
    }
    for (let idx = startIdx; idx <= endIdx; idx++) {
      ringPoints.push(pts[idx]);
    }
    if (outgoing.corner && i === k - 1) {
      ringPoints.push(outgoing.corner);
    }
  }
  if (ringPoints.length > 0) {
    ringPoints.push({ ...ringPoints[0] });
  }
  return { ringPoints, maxPairGap: best.maxPairGap, totalGap: best.totalGap };
}

/**
 * 尝试将刚画完的一笔与最近 1–3 笔近邻自由墨迹吸合拼环并识别为标准节点。
 * 守门条件：单笔简单开放线段、整体外接盒 >= 60×40（防框外小汉字「口」误合）、端点容差 max(28/z, 0.20*diag) 且支持角部微出头裁切。
 */
export function recognizeMultiStrokeShape(
  newStroke: SketchStroke,
  recentFreeStrokes: readonly SketchStroke[],
  existingNodes: readonly SketchNode[],
  zoom: number,
): MultiStrokeMatch | null {
  const safeZoom = clampZoom(zoom);
  if (!isSimpleOpenCandidate(newStroke, safeZoom)) return null;

  const candidates = recentFreeStrokes
    .filter((s) => s.id !== newStroke.id && isSimpleOpenCandidate(s, safeZoom))
    .slice(-6);
  if (candidates.length === 0) return null;

  // 生成包含 newStroke 的 2–4 笔子集（优先尝试 4 笔 → 3 笔 → 2 笔，避免 4 笔矩形中途漏掉已画好的边）
  const trySize = (k: number): MultiStrokeMatch | null => {
    const need = k - 1;
    if (candidates.length < need) return null;
    const subsets: SketchStroke[][] = [];
    const pick = (start: number, acc: SketchStroke[]) => {
      if (acc.length === need) {
        subsets.push([newStroke, ...acc]);
        return;
      }
      for (let i = start; i < candidates.length; i++) {
        acc.push(candidates[i]);
        pick(i + 1, acc);
        acc.pop();
      }
    };
    pick(0, []);

    let bestMatch: { match: MultiStrokeMatch; score: number } | null = null;
    for (const subset of subsets) {
      const allPts: SketchPoint[] = [];
      for (const s of subset) {
        for (const p of s.points) {
          if (Number.isFinite(p.x) && Number.isFinite(p.y)) allPts.push(p);
        }
      }
      if (allPts.length < 4) continue;
      const bbox = getBBox(allPts);
      // 最小尺寸门槛，防随手写的小号「口」「日」误合为步骤框
      if (bbox.width < 60 / safeZoom || bbox.height < 40 / safeZoom) continue;
      const aspect = bbox.width / bbox.height;
      if (aspect < 0.25 || aspect > 4.5) continue;

      // 每笔均需具有实质长度贡献（防止极短点画搭便车）
      const minStrokeLen = bbox.diag * 0.12;
      if (subset.some((s) => computePathLength(s.points) < minStrokeLen)) continue;

      const maxGap = Math.max(28 / safeZoom, bbox.diag * 0.2);
      const chained = chainStrokesIntoClosedRing(subset, maxGap);
      if (!chained) continue;

      const resampledOutcome = resampleStrokeSafe(chained.ringPoints, 4 / safeZoom);
      if (resampledOutcome.aborted || resampledOutcome.points.length < 6) continue;
      const resampled = resampledOutcome.points;
      const ringBbox = getBBox(resampled);
      const dpEps = Math.max(6 / safeZoom, ringBbox.diag * 0.04);
      const simplified = simplifyDouglasPeucker(resampled, dpEps);
      const nodeType = classifyClosedShape(resampled, simplified, ringBbox, safeZoom);
      if (!nodeType) continue;

      let subType: SketchTerminatorSubType | undefined;
      if (nodeType === 'terminator') {
        const hasStart = existingNodes.some((n) => n.type === 'terminator' && n.subType === 'start');
        subType = hasStart ? 'end' : 'start';
      }
      const match: MultiStrokeMatch = {
        nodeType,
        subType,
        bounds: buildClampedNodeBounds(ringBbox, nodeType),
        consumedFreeStrokeIds: subset.slice(1).map((s) => s.id),
        rawStrokes: subset,
      };
      const score = chained.maxPairGap * 10 + chained.totalGap;
      if (!bestMatch || score < bestMatch.score) {
        bestMatch = { match, score };
      }
    }
    return bestMatch ? bestMatch.match : null;
  };

  for (const k of [4, 3, 2]) {
    const matched = trySize(k);
    if (matched) return matched;
  }
  return null;
}

// =============================================================================
// 橡皮擦命中与局部切分（自由墨迹/框内草字支持局部擦除一段；节点/连线按对象擦除）
// =============================================================================

export interface StrokeSplitPreview {
  /** 保留的子段（世界坐标，或节点框内局部坐标） */
  keptSegments: SketchPoint[][];
  /** 被擦除的子段（用于在拖拽橡皮擦时标红变淡实时预览） */
  erasedSegments: SketchPoint[][];
  changed: boolean;
}

export interface EraseTargets {
  nodeIds: Set<string>;
  edgeIds: Set<string>;
  freeStrokeSplits: Map<string, StrokeSplitPreview>;
  nodeInkSplits: Map<string, StrokeSplitPreview>;
  erasedStrokeCount: number;
  trimmedStrokeCount: number;
  totalCount: number;
}

function distanceSegmentToSegment(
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

function polylineBBox(
  pts: readonly SketchPoint[],
  offsetX = 0,
  offsetY = 0,
): { minX: number; minY: number; maxX: number; maxY: number } | null {
  if (pts.length === 0) return null;
  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const p of pts) {
    const x = p.x + offsetX;
    const y = p.y + offsetY;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return { minX, minY, maxX, maxY };
}

function polylinesWithinDistance(
  eraserPts: readonly SketchPoint[],
  eraserBox: { minX: number; minY: number; maxX: number; maxY: number },
  targetPts: readonly SketchPoint[],
  threshold: number,
  offsetX = 0,
  offsetY = 0,
): boolean {
  if (eraserPts.length === 0 || targetPts.length === 0) return false;
  const targetBox = polylineBBox(targetPts, offsetX, offsetY);
  if (!targetBox) return false;
  if (
    eraserBox.maxX + threshold < targetBox.minX ||
    eraserBox.minX - threshold > targetBox.maxX ||
    eraserBox.maxY + threshold < targetBox.minY ||
    eraserBox.minY - threshold > targetBox.maxY
  ) {
    return false;
  }

  const eCount = eraserPts.length;
  const tCount = targetPts.length;
  const eSegs = Math.max(1, eCount - 1);
  const tSegs = Math.max(1, tCount - 1);

  for (let i = 0; i < eSegs; i++) {
    const a1 = eraserPts[i];
    const a2 = eCount === 1 ? a1 : eraserPts[i + 1];
    for (let j = 0; j < tSegs; j++) {
      const b1 = { x: targetPts[j].x + offsetX, y: targetPts[j].y + offsetY };
      const b2 =
        tCount === 1
          ? b1
          : { x: targetPts[j + 1].x + offsetX, y: targetPts[j + 1].y + offsetY };
      if (distanceSegmentToSegment(a1, a2, b1, b2) <= threshold) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 局部擦除切分算法（Polyline Splitting）：
 * 先按 4/zoom 均匀重采样（确保 2 点超长直线也能从中间精准擦断），移除落入擦除半径的点，
 * 将剩余连续点段切分为 0、1 或多条保留子笔迹，并过滤肉眼不可见的微小残点。
 */
export function splitStrokeByEraser(
  strokePts: readonly SketchPoint[],
  eraserPts: readonly SketchPoint[],
  eraserBox: { minX: number; minY: number; maxX: number; maxY: number },
  radius: number,
  zoom: number,
  offsetX = 0,
  offsetY = 0,
): StrokeSplitPreview {
  if (strokePts.length === 0 || eraserPts.length === 0) {
    return { keptSegments: [], erasedSegments: [], changed: false };
  }
  const targetBox = polylineBBox(strokePts, offsetX, offsetY);
  if (
    !targetBox ||
    eraserBox.maxX + radius < targetBox.minX ||
    eraserBox.minX - radius > targetBox.maxX ||
    eraserBox.maxY + radius < targetBox.minY ||
    eraserBox.minY - radius > targetBox.maxY
  ) {
    return { keptSegments: [], erasedSegments: [], changed: false };
  }

  const worldStroke =
    offsetX === 0 && offsetY === 0
      ? strokePts
      : strokePts.map((p) => ({ x: p.x + offsetX, y: p.y + offsetY }));
  const safeZoom = clampZoom(zoom);
  const resampledOutcome = resampleStrokeSafe(worldStroke, 4 / safeZoom, 800);
  const samples =
    resampledOutcome.aborted || resampledOutcome.points.length === 0
      ? worldStroke
      : resampledOutcome.points;

  const isErased: boolean[] = new Array<boolean>(samples.length);
  let hitCount = 0;
  for (let i = 0; i < samples.length; i++) {
    const p = samples[i];
    const dist =
      eraserPts.length === 1
        ? Math.hypot(p.x - eraserPts[0].x, p.y - eraserPts[0].y)
        : distancePointToPolyline(p, eraserPts);
    const hit = dist <= radius;
    isErased[i] = hit;
    if (hit) hitCount++;
  }

  if (hitCount === 0) {
    return { keptSegments: [], erasedSegments: [], changed: false };
  }

  const toLocal = (p: SketchPoint): SketchPoint => ({
    x: roundCoord(p.x - offsetX),
    y: roundCoord(p.y - offsetY),
  });
  const minKeptLen = 5 / safeZoom;

  const keptSegments: SketchPoint[][] = [];
  const erasedSegments: SketchPoint[][] = [];
  let curKept: SketchPoint[] = [];
  let curErased: SketchPoint[] = [];

  for (let i = 0; i < samples.length; i++) {
    if (isErased[i]) {
      if (curKept.length > 0) {
        if (curKept.length >= 2 && computePathLength(curKept) >= minKeptLen) {
          keptSegments.push(curKept);
        } else {
          // 过短残碎段归入擦除预览，避免留下孤立小噪点
          curErased.push(...curKept);
        }
        curKept = [];
      }
      if (curErased.length === 0 && i > 0 && !isErased[i - 1]) {
        curErased.push(toLocal(samples[i - 1]));
      }
      curErased.push(toLocal(samples[i]));
    } else {
      if (curErased.length > 0) {
        curErased.push(toLocal(samples[i]));
        erasedSegments.push(curErased);
        curErased = [];
      }
      curKept.push(toLocal(samples[i]));
    }
  }

  if (curKept.length > 0) {
    if (curKept.length >= 2 && computePathLength(curKept) >= minKeptLen) {
      keptSegments.push(curKept);
    } else {
      erasedSegments.push(curKept);
    }
  }
  if (curErased.length > 0) {
    erasedSegments.push(curErased);
  }

  return { keptSegments, erasedSegments, changed: true };
}

function eraserHitsNode(
  eraserPts: readonly SketchPoint[],
  eraserBox: { minX: number; minY: number; maxX: number; maxY: number },
  node: SketchNode,
  pad: number,
): boolean {
  if (
    eraserBox.maxX + pad < node.x ||
    eraserBox.minX - pad > node.x + node.width ||
    eraserBox.maxY + pad < node.y ||
    eraserBox.minY - pad > node.y + node.height
  ) {
    return false;
  }
  for (const p of eraserPts) {
    if (isPointInsideNodeShape(p, node)) return true;
  }
  const outline: SketchPoint[] =
    node.type === 'decision'
      ? [...getNodeDiamondPoints(node), getNodeDiamondPoints(node)[0]]
      : [
          { x: node.x, y: node.y },
          { x: node.x + node.width, y: node.y },
          { x: node.x + node.width, y: node.y + node.height },
          { x: node.x, y: node.y + node.height },
          { x: node.x, y: node.y },
        ];
  return polylinesWithinDistance(eraserPts, eraserBox, outline, pad);
}

/**
 * 橡皮擦命中计算（纯函数，兼用于拖拽实时局部预览与抬笔原子提交）：
 * - 命中自由墨迹 → 局部切分擦除命中的一段，保留其余部分（整笔全中则彻底移除）；
 * - 命中节点框内手写草字 → 仅局部擦除该草字，同一笔不连带删除外框节点；
 * - 命中连线 → 擦除该连线；
 * - 命中节点（且本笔未擦除该节点内草字）→ 擦除该节点及其关联连线。
 */
export function computeEraseTargets(
  doc: {
    nodes: readonly SketchNode[];
    edges: readonly SketchEdge[];
    freeStrokes: readonly SketchStroke[];
  },
  eraserPoints: readonly SketchPoint[],
  zoom: number,
  eraserRadiusPx = 14,
): EraseTargets {
  const nodeIds = new Set<string>();
  const edgeIds = new Set<string>();
  const freeStrokeSplits = new Map<string, StrokeSplitPreview>();
  const nodeInkSplits = new Map<string, StrokeSplitPreview>();
  const validPts = eraserPoints.filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
  const eraserBox = polylineBBox(validPts);
  if (!eraserBox) {
    return {
      nodeIds,
      edgeIds,
      freeStrokeSplits,
      nodeInkSplits,
      erasedStrokeCount: 0,
      trimmedStrokeCount: 0,
      totalCount: 0,
    };
  }

  const safeZoom = clampZoom(zoom);
  const safeRadiusPx =
    Number.isFinite(eraserRadiusPx) ? Math.min(48, Math.max(4, eraserRadiusPx)) : 14;
  const baseRadius = safeRadiusPx / safeZoom;
  let erasedStrokeCount = 0;
  let trimmedStrokeCount = 0;

  for (const s of doc.freeStrokes) {
    const tol = baseRadius + Math.max(1, s.width / 2);
    const split = splitStrokeByEraser(s.points, validPts, eraserBox, tol, safeZoom);
    if (split.changed) {
      freeStrokeSplits.set(s.id, split);
      if (split.keptSegments.length === 0) erasedStrokeCount++;
      else trimmedStrokeCount++;
    }
  }

  const nodesWithHitInk = new Set<string>();
  for (const node of doc.nodes) {
    for (const s of node.inkStrokes) {
      const tol = baseRadius + Math.max(1, s.width / 2);
      const split = splitStrokeByEraser(
        s.points,
        validPts,
        eraserBox,
        tol,
        safeZoom,
        node.x,
        node.y,
      );
      if (split.changed) {
        nodeInkSplits.set(s.id, split);
        nodesWithHitInk.add(node.id);
        if (split.keptSegments.length === 0) erasedStrokeCount++;
        else trimmedStrokeCount++;
      }
    }
  }

  const edgePolylines = buildEdgePolylines(doc.nodes, doc.edges);
  for (const edge of doc.edges) {
    const poly = edgePolylines.get(edge.id);
    if (!poly) continue;
    if (polylinesWithinDistance(validPts, eraserBox, poly.samples, baseRadius + 2 / safeZoom)) {
      edgeIds.add(edge.id);
    }
  }

  const nodePad = baseRadius * 0.55;
  for (const node of doc.nodes) {
    if (nodesWithHitInk.has(node.id)) continue;
    if (eraserHitsNode(validPts, eraserBox, node, nodePad)) {
      nodeIds.add(node.id);
    }
  }

  if (nodeIds.size > 0) {
    for (const edge of doc.edges) {
      if (nodeIds.has(edge.sourceId) || nodeIds.has(edge.targetId)) {
        edgeIds.add(edge.id);
      }
    }
  }

  const totalCount =
    nodeIds.size + edgeIds.size + freeStrokeSplits.size + nodeInkSplits.size;
  return {
    nodeIds,
    edgeIds,
    freeStrokeSplits,
    nodeInkSplits,
    erasedStrokeCount,
    trimmedStrokeCount,
    totalCount,
  };
}

/** 将橡皮擦命中与局部切分集合原子应用到文档（严守单类与总墨迹上限，不命中返回原引用） */
export function applyEraseTargets<
  T extends { nodes: SketchNode[]; edges: SketchEdge[]; freeStrokes: SketchStroke[] },
>(doc: T, targets: EraseTargets, nextStrokeId: () => string = newStrokeId): T {
  if (targets.totalCount === 0) return doc;

  // 先统计删除节点与整笔移除后的基础墨迹总量，确保局部切分产生新段时严守上限
  let totalStrokes = 0;
  for (const n of doc.nodes) {
    if (targets.nodeIds.has(n.id)) continue;
    for (const s of n.inkStrokes) {
      const split = targets.nodeInkSplits.get(s.id);
      if (!split) totalStrokes++;
      else if (split.keptSegments.length > 0) totalStrokes++;
    }
  }
  for (const s of doc.freeStrokes) {
    const split = targets.freeStrokeSplits.get(s.id);
    if (!split) totalStrokes++;
    else if (split.keptSegments.length > 0) totalStrokes++;
  }

  const nextNodes = doc.nodes
    .filter((n) => !targets.nodeIds.has(n.id))
    .map((n) => {
      if (targets.nodeInkSplits.size === 0 || n.inkStrokes.length === 0) return n;
      let mutated = false;
      const outInk: SketchStroke[] = [];
      let baseCount = 0;
      for (const s of n.inkStrokes) {
        const split = targets.nodeInkSplits.get(s.id);
        if (!split || split.keptSegments.length > 0) baseCount++;
      }
      for (const s of n.inkStrokes) {
        const split = targets.nodeInkSplits.get(s.id);
        if (!split) {
          outInk.push(s);
          continue;
        }
        mutated = true;
        for (let idx = 0; idx < split.keptSegments.length; idx++) {
          if (idx === 0) {
            outInk.push({ ...s, points: split.keptSegments[idx] });
          } else if (
            baseCount < SKETCH_LIMITS.maxNodeInkStrokes &&
            totalStrokes < SKETCH_LIMITS.maxTotalStrokes
          ) {
            outInk.push({
              id: nextStrokeId(),
              points: split.keptSegments[idx],
              color: s.color,
              width: s.width,
            });
            baseCount++;
            totalStrokes++;
          }
        }
      }
      return mutated ? { ...n, inkStrokes: outInk } : n;
    });

  const nextEdges = doc.edges.filter(
    (e) =>
      !targets.edgeIds.has(e.id) &&
      !targets.nodeIds.has(e.sourceId) &&
      !targets.nodeIds.has(e.targetId),
  );

  let freeBaseCount = 0;
  for (const s of doc.freeStrokes) {
    const split = targets.freeStrokeSplits.get(s.id);
    if (!split || split.keptSegments.length > 0) freeBaseCount++;
  }
  const nextFreeStrokes: SketchStroke[] = [];
  for (const s of doc.freeStrokes) {
    const split = targets.freeStrokeSplits.get(s.id);
    if (!split) {
      nextFreeStrokes.push(s);
      continue;
    }
    for (let idx = 0; idx < split.keptSegments.length; idx++) {
      if (idx === 0) {
        nextFreeStrokes.push({ ...s, points: split.keptSegments[idx] });
      } else if (
        freeBaseCount < SKETCH_LIMITS.maxFreeStrokes &&
        totalStrokes < SKETCH_LIMITS.maxTotalStrokes
      ) {
        nextFreeStrokes.push({
          id: nextStrokeId(),
          points: split.keptSegments[idx],
          color: s.color,
          width: s.width,
        });
        freeBaseCount++;
        totalStrokes++;
      }
    }
  }

  return {
    ...doc,
    nodes: nextNodes,
    edges: nextEdges,
    freeStrokes: nextFreeStrokes,
  };
}
