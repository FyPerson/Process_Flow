// /sketch 会议室大屏手绘白板本地持久化与归属复核模块
// 严格对齐 docs/规划/触控手绘白板/方案_20261229_v0.6.md §3.2 / §3.5 / §6 P2

import {
  DEFAULT_STROKE_COLOR,
  DEFAULT_STROKE_WIDTH,
  SAFE_HEX_COLOR_RE,
  SKETCH_LIMITS,
  type SketchDocument,
  type SketchEdge,
  type SketchNode,
  type SketchNodeType,
  type SketchPoint,
  type SketchSide,
  type SketchStroke,
  type SketchTerminatorSubType,
} from '../../types/sketch.ts';
import { decimateStrokeForStorage, roundCoord } from '../../utils/sketchGeometry.ts';

export const SKETCH_STORAGE_KEY = 'bf-touch-sketch-v1';
export const SKETCH_TAB_SESSION_KEY = 'bf-sketch-session-id';

const VALID_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const VALID_SESSION_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
const VALID_NODE_TYPES = new Set<SketchNodeType>(['process', 'decision', 'terminator']);
const VALID_TERMINATOR_SUBTYPES = new Set<SketchTerminatorSubType>(['start', 'end']);
const VALID_SIDES = new Set<SketchSide>(['top', 'right', 'bottom', 'left']);

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface PersistedStrokeV1 {
  id: string;
  /** 扁平交错坐标 [x0, y0, x1, y1, ...] */
  p: number[];
  c: string;
  w: number;
}

interface PersistedNodeV1 {
  id: string;
  type: SketchNodeType;
  subType?: SketchTerminatorSubType;
  x: number;
  y: number;
  width: number;
  height: number;
  label: string;
  inkStrokes: PersistedStrokeV1[];
}

interface PersistedDocumentV1 {
  version: 1;
  sessionId: string;
  title: string;
  nodes: PersistedNodeV1[];
  edges: SketchEdge[];
  freeStrokes: PersistedStrokeV1[];
  sessionOwnerId: number | null;
  convertedCanvasId?: number | null;
  updatedAt: number;
}

export type ReadSketchResult =
  | { status: 'empty' }
  | { status: 'corrupt'; reason: string }
  | { status: 'ok'; doc: SketchDocument };

export type WriteSketchResult =
  | { ok: true; bytes: number }
  | {
      ok: false;
      reason:
        | 'conflict_takeover'
        | 'conflict_deleted_remotely'
        | 'corrupt_storage'
        | 'invalid_document'
        | 'limit_exceeded'
        | 'quota_exceeded'
        | 'storage_error';
      remoteDoc?: SketchDocument;
      corruptReason?: string;
      message?: string;
    };

export type RemoveSketchResult =
  | { ok: true }
  | {
      ok: false;
      reason:
        | 'conflict_takeover'
        | 'conflict_deleted_remotely'
        | 'corrupt_storage'
        | 'storage_error';
      remoteDoc?: SketchDocument;
      corruptReason?: string;
      message?: string;
    };

export function isValidEntityId(id: unknown): id is string {
  return typeof id === 'string' && VALID_ID_RE.test(id);
}

export function isValidSessionId(id: unknown): id is string {
  return typeof id === 'string' && VALID_SESSION_ID_RE.test(id);
}

export function isDocumentEmpty(
  doc: Pick<SketchDocument, 'nodes' | 'edges' | 'freeStrokes'>,
): boolean {
  return doc.nodes.length === 0 && doc.edges.length === 0 && doc.freeStrokes.length === 0;
}

export function countTotalStrokes(
  doc: Pick<SketchDocument, 'nodes' | 'freeStrokes'>,
): number {
  let total = doc.freeStrokes.length;
  for (const node of doc.nodes) {
    total += node.inkStrokes.length;
  }
  return total;
}

/** 计算字符串真实 UTF-8 字节长度（精准匹配 1.5 MB 存储门禁） */
export function measureUtf8Bytes(text: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text).byteLength;
  }
  return Buffer.byteLength(text, 'utf8');
}

function serializeStroke(stroke: SketchStroke, zoom: number): PersistedStrokeV1 | null {
  const decimated = decimateStrokeForStorage(
    stroke.points,
    zoom,
    SKETCH_LIMITS.maxPersistedPoints,
  );
  if (decimated.length === 0) return null;
  const flat: number[] = [];
  for (const pt of decimated) {
    if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) continue;
    flat.push(roundCoord(pt.x), roundCoord(pt.y));
  }
  if (flat.length < 2) return null;
  const safeColor = SAFE_HEX_COLOR_RE.test(stroke.color) ? stroke.color : DEFAULT_STROKE_COLOR;
  const safeWidth =
    Number.isFinite(stroke.width) && stroke.width > 0
      ? Math.min(40, Math.max(0.5, roundCoord(stroke.width)))
      : DEFAULT_STROKE_WIDTH;
  return {
    id: stroke.id,
    p: flat,
    c: safeColor,
    w: safeWidth,
  };
}

export type SerializeResult =
  | { ok: true; json: string; bytes: number }
  | {
      ok: false;
      reason: 'invalid_document' | 'limit_exceeded' | 'quota_exceeded';
      message: string;
    };

/** 扁平化序列化并严格复用反序列化结构契约（保证写入成功的记录必能安全回读）及 1.5 MB UTF-8 门禁 */
export function serializeSketchDocument(doc: SketchDocument, zoom = 1): SerializeResult {
  if (!isValidSessionId(doc.sessionId)) {
    return { ok: false, reason: 'invalid_document', message: '草稿缺少合法会话标识' };
  }
  if (typeof doc.title !== 'string') {
    return { ok: false, reason: 'invalid_document', message: '草稿标题类型非法' };
  }
  if (doc.nodes.length > SKETCH_LIMITS.maxNodes) {
    return {
      ok: false,
      reason: 'limit_exceeded',
      message: `节点数量超过上限（${SKETCH_LIMITS.maxNodes}）`,
    };
  }
  if (doc.edges.length > SKETCH_LIMITS.maxEdges) {
    return {
      ok: false,
      reason: 'limit_exceeded',
      message: `连线数量超过上限（${SKETCH_LIMITS.maxEdges}）`,
    };
  }
  if (doc.freeStrokes.length > SKETCH_LIMITS.maxFreeStrokes) {
    return {
      ok: false,
      reason: 'limit_exceeded',
      message: `自由墨迹数量超过上限（${SKETCH_LIMITS.maxFreeStrokes}）`,
    };
  }
  if (countTotalStrokes(doc) > SKETCH_LIMITS.maxTotalStrokes) {
    return {
      ok: false,
      reason: 'limit_exceeded',
      message: `墨迹总数超过上限（${SKETCH_LIMITS.maxTotalStrokes}）`,
    };
  }

  const seenNodeIds = new Set<string>();
  const seenEdgeIds = new Set<string>();
  const seenStrokeIds = new Set<string>();

  const persistedNodes: PersistedNodeV1[] = [];
  for (const node of doc.nodes) {
    if (!isValidEntityId(node.id)) {
      return { ok: false, reason: 'invalid_document', message: '节点 ID 非法，已中止写入以保护原稿' };
    }
    if (seenNodeIds.has(node.id)) {
      return { ok: false, reason: 'invalid_document', message: '检测到重复节点 ID，已中止写入以保护原稿' };
    }
    seenNodeIds.add(node.id);

    if (!VALID_NODE_TYPES.has(node.type)) {
      return { ok: false, reason: 'invalid_document', message: '节点类型非法，已中止写入' };
    }
    if (
      node.subType !== undefined &&
      (node.type !== 'terminator' || !VALID_TERMINATOR_SUBTYPES.has(node.subType))
    ) {
      return { ok: false, reason: 'invalid_document', message: '起止节点子类型非法，已中止写入' };
    }
    const rx = roundCoord(node.x);
    const ry = roundCoord(node.y);
    const rw = roundCoord(node.width);
    const rh = roundCoord(node.height);
    if (
      !Number.isFinite(rx) ||
      !Number.isFinite(ry) ||
      !Number.isFinite(rw) ||
      !Number.isFinite(rh) ||
      rw <= 0 ||
      rh <= 0 ||
      rw > 10000 ||
      rh > 10000
    ) {
      return { ok: false, reason: 'invalid_document', message: '节点几何坐标或尺寸超出合法范围，已中止写入' };
    }
    if (typeof node.label !== 'string') {
      return { ok: false, reason: 'invalid_document', message: '节点标签非法，已中止写入' };
    }
    if (node.inkStrokes.length > SKETCH_LIMITS.maxNodeInkStrokes) {
      return {
        ok: false,
        reason: 'limit_exceeded',
        message: `单个节点框内墨迹超过上限（${SKETCH_LIMITS.maxNodeInkStrokes}）`,
      };
    }
    const strokes: PersistedStrokeV1[] = [];
    for (const s of node.inkStrokes) {
      if (!isValidEntityId(s.id) || seenStrokeIds.has(s.id)) {
        return { ok: false, reason: 'invalid_document', message: '框内墨迹 ID 非法或重复，已中止写入' };
      }
      seenStrokeIds.add(s.id);
      const encoded = serializeStroke(s, zoom);
      if (encoded) strokes.push(encoded);
    }
    const persistedNode: PersistedNodeV1 = {
      id: node.id,
      type: node.type,
      x: rx,
      y: ry,
      width: rw,
      height: rh,
      label: node.label.slice(0, 200),
      inkStrokes: strokes,
    };
    if (node.type === 'terminator' && node.subType) {
      persistedNode.subType = node.subType;
    }
    persistedNodes.push(persistedNode);
  }

  const persistedEdges: SketchEdge[] = [];
  for (const e of doc.edges) {
    if (!isValidEntityId(e.id) || seenEdgeIds.has(e.id)) {
      return { ok: false, reason: 'invalid_document', message: '连线 ID 非法或重复，已中止写入' };
    }
    seenEdgeIds.add(e.id);
    if (!VALID_SIDES.has(e.sourceSide) || !VALID_SIDES.has(e.targetSide)) {
      return { ok: false, reason: 'invalid_document', message: '连线锚点方向非法，已中止写入' };
    }
    if (!seenNodeIds.has(e.sourceId) || !seenNodeIds.has(e.targetId) || e.sourceId === e.targetId) {
      continue;
    }
    persistedEdges.push({
      id: e.id,
      sourceId: e.sourceId,
      targetId: e.targetId,
      sourceSide: e.sourceSide,
      targetSide: e.targetSide,
    });
  }

  const persistedFree: PersistedStrokeV1[] = [];
  for (const s of doc.freeStrokes) {
    if (!isValidEntityId(s.id) || seenStrokeIds.has(s.id)) {
      return { ok: false, reason: 'invalid_document', message: '自由墨迹 ID 非法或重复，已中止写入' };
    }
    seenStrokeIds.add(s.id);
    const encoded = serializeStroke(s, zoom);
    if (encoded) persistedFree.push(encoded);
  }

  const payload: PersistedDocumentV1 = {
    version: 1,
    sessionId: doc.sessionId,
    title: doc.title.slice(0, 200),
    nodes: persistedNodes,
    edges: persistedEdges,
    freeStrokes: persistedFree,
    sessionOwnerId:
      typeof doc.sessionOwnerId === 'number' && Number.isSafeInteger(doc.sessionOwnerId) && doc.sessionOwnerId > 0
        ? doc.sessionOwnerId
        : null,
    updatedAt: Number.isFinite(doc.updatedAt) ? Math.floor(doc.updatedAt) : Date.now(),
  };

  if (
    typeof doc.convertedCanvasId === 'number' &&
    Number.isSafeInteger(doc.convertedCanvasId) &&
    doc.convertedCanvasId > 0
  ) {
    payload.convertedCanvasId = doc.convertedCanvasId;
  } else if (doc.convertedCanvasId === null) {
    payload.convertedCanvasId = null;
  }

  const json = JSON.stringify(payload);
  const bytes = measureUtf8Bytes(json);
  if (bytes > SKETCH_LIMITS.maxStorageBytes) {
    return {
      ok: false,
      reason: 'quota_exceeded',
      message: `草稿体积（${Math.ceil(bytes / 1024)} KB）超过本地暂存上限（1500 KB），建议先导出 PNG 或精简内容`,
    };
  }
  return { ok: true, json, bytes };
}

function parsePersistedStroke(
  raw: unknown,
  seenStrokeIds: Set<string>,
): SketchStroke | { corrupt: string } {
  if (!raw || typeof raw !== 'object') return { corrupt: 'invalid_stroke_object' };
  const obj = raw as Record<string, unknown>;
  if (!isValidEntityId(obj.id)) return { corrupt: 'invalid_stroke_id' };
  if (seenStrokeIds.has(obj.id)) return { corrupt: 'duplicate_stroke_id' };
  seenStrokeIds.add(obj.id);

  if (!Array.isArray(obj.p) || obj.p.length < 2 || obj.p.length % 2 !== 0) {
    return { corrupt: 'invalid_stroke_points' };
  }
  if (obj.p.length / 2 > SKETCH_LIMITS.maxPersistedPoints * 2) {
    return { corrupt: 'stroke_points_overflow' };
  }
  const points: SketchPoint[] = [];
  for (let i = 0; i < obj.p.length; i += 2) {
    const x = obj.p[i];
    const y = obj.p[i + 1];
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
      return { corrupt: 'non_finite_stroke_point' };
    }
    points.push({ x, y });
  }
  if (typeof obj.c !== 'string' || !SAFE_HEX_COLOR_RE.test(obj.c)) {
    return { corrupt: 'invalid_stroke_color' };
  }
  if (typeof obj.w !== 'number' || !Number.isFinite(obj.w) || obj.w <= 0 || obj.w > 40) {
    return { corrupt: 'invalid_stroke_width' };
  }
  return { id: obj.id, points, color: obj.c, width: obj.w };
}

/** 严格反序列化与结构校验：拒收缺 sessionId、重复节点/边/墨迹 ID、非法坐标或损坏 JSON */
export function deserializeSketchDocument(raw: string | null): ReadSketchResult {
  if (raw === null || raw.trim() === '') {
    return { status: 'empty' };
  }
  if (measureUtf8Bytes(raw) > SKETCH_LIMITS.maxStorageBytes * 2) {
    return { status: 'corrupt', reason: 'payload_too_large' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'corrupt', reason: 'invalid_json' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { status: 'corrupt', reason: 'invalid_root' };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.version !== 1) return { status: 'corrupt', reason: 'unsupported_version' };
  if (!isValidSessionId(obj.sessionId)) return { status: 'corrupt', reason: 'missing_session_id' };
  if (typeof obj.title !== 'string') return { status: 'corrupt', reason: 'invalid_title' };
  if (typeof obj.updatedAt !== 'number' || !Number.isFinite(obj.updatedAt)) {
    return { status: 'corrupt', reason: 'invalid_updated_at' };
  }
  if (
    obj.sessionOwnerId !== null &&
    (typeof obj.sessionOwnerId !== 'number' ||
      !Number.isSafeInteger(obj.sessionOwnerId) ||
      obj.sessionOwnerId <= 0)
  ) {
    return { status: 'corrupt', reason: 'invalid_session_owner_id' };
  }
  if (
    obj.convertedCanvasId !== undefined &&
    obj.convertedCanvasId !== null &&
    (typeof obj.convertedCanvasId !== 'number' ||
      !Number.isSafeInteger(obj.convertedCanvasId) ||
      obj.convertedCanvasId <= 0)
  ) {
    return { status: 'corrupt', reason: 'invalid_converted_canvas_id' };
  }
  if (!Array.isArray(obj.nodes) || !Array.isArray(obj.edges) || !Array.isArray(obj.freeStrokes)) {
    return { status: 'corrupt', reason: 'invalid_collections' };
  }
  if (obj.nodes.length > SKETCH_LIMITS.maxNodes || obj.edges.length > SKETCH_LIMITS.maxEdges) {
    return { status: 'corrupt', reason: 'collection_limit_exceeded' };
  }
  if (obj.freeStrokes.length > SKETCH_LIMITS.maxFreeStrokes) {
    return { status: 'corrupt', reason: 'free_strokes_limit_exceeded' };
  }

  const seenNodeIds = new Set<string>();
  const seenEdgeIds = new Set<string>();
  const seenStrokeIds = new Set<string>();
  let totalStrokes = 0;

  const nodes: SketchNode[] = [];
  for (const rawNode of obj.nodes) {
    if (!rawNode || typeof rawNode !== 'object') {
      return { status: 'corrupt', reason: 'invalid_node_object' };
    }
    const n = rawNode as Record<string, unknown>;
    if (!isValidEntityId(n.id)) return { status: 'corrupt', reason: 'invalid_node_id' };
    if (seenNodeIds.has(n.id)) return { status: 'corrupt', reason: 'duplicate_node_id' };
    seenNodeIds.add(n.id);

    if (typeof n.type !== 'string' || !VALID_NODE_TYPES.has(n.type as SketchNodeType)) {
      return { status: 'corrupt', reason: 'invalid_node_type' };
    }
    const nodeType = n.type as SketchNodeType;
    let subType: SketchTerminatorSubType | undefined;
    if (n.subType !== undefined) {
      if (
        nodeType !== 'terminator' ||
        typeof n.subType !== 'string' ||
        !VALID_TERMINATOR_SUBTYPES.has(n.subType as SketchTerminatorSubType)
      ) {
        return { status: 'corrupt', reason: 'invalid_node_subtype' };
      }
      subType = n.subType as SketchTerminatorSubType;
    } else if (nodeType === 'terminator') {
      subType = 'start';
    }
    if (
      typeof n.x !== 'number' ||
      typeof n.y !== 'number' ||
      typeof n.width !== 'number' ||
      typeof n.height !== 'number' ||
      !Number.isFinite(n.x) ||
      !Number.isFinite(n.y) ||
      !Number.isFinite(n.width) ||
      !Number.isFinite(n.height) ||
      n.width <= 0 ||
      n.height <= 0 ||
      n.width > 10000 ||
      n.height > 10000
    ) {
      return { status: 'corrupt', reason: 'invalid_node_geometry' };
    }
    if (typeof n.label !== 'string') return { status: 'corrupt', reason: 'invalid_node_label' };
    if (!Array.isArray(n.inkStrokes) || n.inkStrokes.length > SKETCH_LIMITS.maxNodeInkStrokes) {
      return { status: 'corrupt', reason: 'invalid_node_ink_strokes' };
    }

    const inkStrokes: SketchStroke[] = [];
    for (const rawStroke of n.inkStrokes) {
      const parsedStroke = parsePersistedStroke(rawStroke, seenStrokeIds);
      if ('corrupt' in parsedStroke) {
        return { status: 'corrupt', reason: parsedStroke.corrupt };
      }
      inkStrokes.push(parsedStroke);
      totalStrokes++;
    }

    nodes.push({
      id: n.id,
      type: nodeType,
      subType,
      x: n.x,
      y: n.y,
      width: n.width,
      height: n.height,
      label: n.label.slice(0, 200),
      inkStrokes,
    });
  }

  const edges: SketchEdge[] = [];
  for (const rawEdge of obj.edges) {
    if (!rawEdge || typeof rawEdge !== 'object') {
      return { status: 'corrupt', reason: 'invalid_edge_object' };
    }
    const e = rawEdge as Record<string, unknown>;
    if (!isValidEntityId(e.id)) return { status: 'corrupt', reason: 'invalid_edge_id' };
    if (seenEdgeIds.has(e.id)) return { status: 'corrupt', reason: 'duplicate_edge_id' };
    seenEdgeIds.add(e.id);

    if (
      typeof e.sourceId !== 'string' ||
      typeof e.targetId !== 'string' ||
      !seenNodeIds.has(e.sourceId) ||
      !seenNodeIds.has(e.targetId) ||
      e.sourceId === e.targetId
    ) {
      // 方案 §3.2：孤儿边与自环边直接剔除，不因单条悬挂边丢弃整场会议草稿
      continue;
    }
    if (
      typeof e.sourceSide !== 'string' ||
      !VALID_SIDES.has(e.sourceSide as SketchSide) ||
      typeof e.targetSide !== 'string' ||
      !VALID_SIDES.has(e.targetSide as SketchSide)
    ) {
      return { status: 'corrupt', reason: 'invalid_edge_sides' };
    }
    edges.push({
      id: e.id,
      sourceId: e.sourceId,
      targetId: e.targetId,
      sourceSide: e.sourceSide as SketchSide,
      targetSide: e.targetSide as SketchSide,
    });
  }

  const freeStrokes: SketchStroke[] = [];
  for (const rawStroke of obj.freeStrokes) {
    const parsedStroke = parsePersistedStroke(rawStroke, seenStrokeIds);
    if ('corrupt' in parsedStroke) {
      return { status: 'corrupt', reason: parsedStroke.corrupt };
    }
    freeStrokes.push(parsedStroke);
    totalStrokes++;
  }
  if (totalStrokes > SKETCH_LIMITS.maxTotalStrokes) {
    return { status: 'corrupt', reason: 'total_strokes_limit_exceeded' };
  }

  const doc: SketchDocument = {
    version: 1,
    sessionId: obj.sessionId,
    title: obj.title.slice(0, 200),
    nodes,
    edges,
    freeStrokes,
    sessionOwnerId: obj.sessionOwnerId as number | null,
    updatedAt: obj.updatedAt,
  };
  if (obj.convertedCanvasId !== undefined) {
    doc.convertedCanvasId = obj.convertedCanvasId as number | null;
  }
  return { status: 'ok', doc };
}

export function readSketchStorage(storage: StorageLike | null): ReadSketchResult {
  if (!storage) return { status: 'empty' };
  try {
    return deserializeSketchDocument(storage.getItem(SKETCH_STORAGE_KEY));
  } catch {
    return { status: 'corrupt', reason: 'storage_read_error' };
  }
}

/**
 * 写入前严格复核共享键归属，防多窗口静默覆写（explicitForce 仅用于用户显式确认覆盖）。
 * 先完成序列化再执行读盘复核→写入，将临界区压缩到最小；保持同步以兼容 pagehide/beforeunload 落盘。
 * 遇读取异常或损坏/不兼容版本记录时 fail-closed 拒绝静默覆盖。
 */
export function writeSketchOwned(
  storage: StorageLike | null,
  doc: SketchDocument,
  expectedSessionId: string,
  hasOwnedLocalRecord: boolean,
  explicitForce = false,
  zoom = 1,
): WriteSketchResult {
  if (!storage) {
    return { ok: false, reason: 'storage_error', message: '当前环境不可访问本地存储' };
  }
  const encoded = serializeSketchDocument({ ...doc, sessionId: expectedSessionId }, zoom);
  if (!encoded.ok) {
    return { ok: false, reason: encoded.reason, message: encoded.message };
  }
  if (!explicitForce) {
    const current = readSketchStorage(storage);
    if (current.status === 'corrupt') {
      if (current.reason === 'storage_read_error') {
        return {
          ok: false,
          reason: 'storage_error',
          message: '本地存储读取异常，已中止自动写入以保护已有存档',
        };
      }
      return {
        ok: false,
        reason: 'corrupt_storage',
        corruptReason: current.reason,
        message: '检测到损坏或不兼容版本的本地存档，已暂停自动覆盖；请先清空大屏或显式确认后再保存',
      };
    }
    if (current.status === 'ok' && current.doc.sessionId !== expectedSessionId) {
      return { ok: false, reason: 'conflict_takeover', remoteDoc: current.doc };
    }
    if (hasOwnedLocalRecord && current.status === 'empty') {
      return { ok: false, reason: 'conflict_deleted_remotely' };
    }
  }
  try {
    storage.setItem(SKETCH_STORAGE_KEY, encoded.json);
    return { ok: true, bytes: encoded.bytes };
  } catch (err) {
    return {
      ok: false,
      reason: 'storage_error',
      message: err instanceof Error ? err.message : '本地存储写入失败',
    };
  }
}

/** 删除前同样严格复核共享键归属；遇读取异常或损坏/不兼容版本记录时 fail-closed，记录已不存在时幂等返回成功 */
export function removeSketchOwned(
  storage: StorageLike | null,
  expectedSessionId: string,
  _hasOwnedLocalRecord: boolean,
  explicitForce = false,
): RemoveSketchResult {
  if (!storage) {
    return { ok: false, reason: 'storage_error', message: '当前环境不可访问本地存储' };
  }
  if (!explicitForce) {
    const current = readSketchStorage(storage);
    if (current.status === 'empty') {
      // 删除操作幂等：共享键本已清空，目标已达成，不再误报 conflict_deleted_remotely
      return { ok: true };
    }
    if (current.status === 'corrupt') {
      if (current.reason === 'storage_read_error') {
        return {
          ok: false,
          reason: 'storage_error',
          message: '本地存储读取异常，已中止自动删除以保护已有存档',
        };
      }
      return {
        ok: false,
        reason: 'corrupt_storage',
        corruptReason: current.reason,
        message: '检测到损坏或不兼容版本的本地存档，请经显式确认后再清理',
      };
    }
    if (current.status === 'ok' && current.doc.sessionId !== expectedSessionId) {
      return { ok: false, reason: 'conflict_takeover', remoteDoc: current.doc };
    }
  }
  try {
    storage.removeItem(SKETCH_STORAGE_KEY);
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      reason: 'storage_error',
      message: err instanceof Error ? err.message : '本地存储删除失败',
    };
  }
}

export function getBrowserLocalStorage(): StorageLike | null {
  try {
    return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
  } catch {
    return null;
  }
}

export function getBrowserSessionStorage(): StorageLike | null {
  try {
    return typeof window !== 'undefined' && window.sessionStorage ? window.sessionStorage : null;
  } catch {
    return null;
  }
}
