// /sketch 已有流程图讨论底图解析、矢量渲染、泳道定位与改动位置摘要（纯函数，零 React 依赖）
// 后端 0 改动：直接消费 GET /api/canvases/:id 返回的 MultiCanvasProject 或本地导出 JSON

import type {
  CanvasSheet,
  FlowConnector,
  FlowDefinition,
  MultiCanvasProject,
  NodeType,
  SystemStatus,
} from '../../types/flow.ts';
import {
  SAFE_HEX_COLOR_RE,
  type SketchDocument,
  type SketchPoint,
  type SketchSide,
} from '../../types/sketch.ts';
import {
  computeEdgeGeometry,
  getNodeDiamondPoints,
  roundCoord,
} from '../../utils/sketchGeometry.ts';

export const MAX_REFERENCE_JSON_BYTES = 2 * 1024 * 1024; // 2 MB 防超大文件卡死

export interface ReferenceLane {
  id: string;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  bgColor: string;
}

export interface ReferenceNode {
  id: string;
  name: string;
  type: NodeType;
  subType?: 'start' | 'end';
  x: number;
  y: number;
  width: number;
  height: number;
  bgColor?: string;
  borderColor?: string;
  systemStatus?: SystemStatus;
  isDeprecated?: boolean;
  laneId: string | null;
  laneName: string | null;
}

export interface ReferenceEdge {
  id: string;
  sourceId: string;
  targetId: string;
  pathD: string;
  arrowPolygon: SketchPoint[];
  label?: string;
  labelPos?: SketchPoint;
  dashed: boolean;
  strokeColor: string;
}

export interface ReferenceFlowBackdrop {
  sourceKind: 'server' | 'json';
  canvasId: number | null;
  canvasName: string;
  sheetId: string;
  sheetName: string;
  lanes: ReferenceLane[];
  groups: ReferenceNode[];
  nodes: ReferenceNode[];
  edges: ReferenceEdge[];
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
}

export interface LaneChangeSummary {
  laneId: string | null;
  laneName: string;
  annotatedNodes: Array<{ nodeId: string; nodeName: string; hitCount: number }>;
  addedSketchNodes: Array<{ label: string; type: 'process' | 'decision' | 'terminator' }>;
  freeAnnotationCount: number;
}

export interface DiscussionChangeSummary {
  totalAnnotations: number;
  totalAddedNodes: number;
  lanes: LaneChangeSummary[];
  markdown: string;
}

function escapeXmlSafe(text: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '');
  return clean
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeColor(raw: unknown, fallback: string): string {
  if (typeof raw === 'string' && SAFE_HEX_COLOR_RE.test(raw.trim())) {
    return raw.trim();
  }
  return fallback;
}

function parseHandleSide(handle: string | undefined): SketchSide | null {
  if (!handle) return null;
  const low = handle.toLowerCase();
  if (low.startsWith('top')) return 'top';
  if (low.startsWith('right')) return 'right';
  if (low.startsWith('bottom')) return 'bottom';
  if (low.startsWith('left')) return 'left';
  return null;
}

function getAnchorPoint(
  node: Pick<ReferenceNode, 'x' | 'y' | 'width' | 'height'>,
  side: SketchSide,
): SketchPoint {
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

function autoSides(src: ReferenceNode, tgt: ReferenceNode): { s: SketchSide; t: SketchSide } {
  const dx = tgt.x + tgt.width / 2 - (src.x + src.width / 2);
  const dy = tgt.y + tgt.height / 2 - (src.y + src.height / 2);
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0 ? { s: 'right', t: 'left' } : { s: 'left', t: 'right' };
  }
  return dy >= 0 ? { s: 'bottom', t: 'top' } : { s: 'top', t: 'bottom' };
}

function buildArrowHead(from: SketchPoint, tip: SketchPoint): SketchPoint[] {
  const dx = tip.x - from.x;
  const dy = tip.y - from.y;
  const len = Math.hypot(dx, dy);
  if (len < 1e-4) {
    return [tip, { x: tip.x - 8, y: tip.y - 4 }, { x: tip.x - 8, y: tip.y + 4 }];
  }
  const ux = dx / len;
  const uy = dy / len;
  const back = 9;
  const wing = 4.5;
  return [
    { x: roundCoord(tip.x), y: roundCoord(tip.y) },
    {
      x: roundCoord(tip.x - ux * back - uy * wing),
      y: roundCoord(tip.y - uy * back + ux * wing),
    },
    {
      x: roundCoord(tip.x - ux * back + uy * wing),
      y: roundCoord(tip.y - uy * back - ux * wing),
    },
  ];
}

function buildEdgeVisual(
  conn: FlowConnector,
  src: ReferenceNode,
  tgt: ReferenceNode,
): ReferenceEdge {
  const auto = autoSides(src, tgt);
  const sSide = parseHandleSide(conn.sourceHandle) ?? auto.s;
  const tSide = parseHandleSide(conn.targetHandle) ?? auto.t;
  const strokeColor = safeColor(
    conn.style?.stroke,
    conn.notImplemented ? '#94a3b8' : '#64748b',
  );
  const dashed = Boolean(conn.notImplemented || conn.style?.strokeDasharray);

  const waypoints = Array.isArray(conn.waypoints)
    ? conn.waypoints.filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y))
    : [];

  let pathD: string;
  let arrowPolygon: SketchPoint[];
  let labelPos: SketchPoint;

  if (waypoints.length > 0) {
    const start = getAnchorPoint(src, sSide);
    const end = getAnchorPoint(tgt, tSide);
    const pts = [start, ...waypoints, end];
    pathD = pts
      .map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${roundCoord(p.x)} ${roundCoord(p.y)}`)
      .join(' ');
    arrowPolygon = buildArrowHead(pts[pts.length - 2], end);
    const midIdx = Math.floor(pts.length / 2);
    const mA = pts[Math.max(0, midIdx - 1)];
    const mB = pts[midIdx];
    labelPos = {
      x: roundCoord((mA.x + mB.x) / 2),
      y: roundCoord((mA.y + mB.y) / 2),
    };
  } else {
    const toGeomNode = (n: ReferenceNode) => ({
      id: n.id,
      type: (n.type === 'decision'
        ? 'decision'
        : n.type === 'terminator'
          ? 'terminator'
          : 'process') as 'process' | 'decision' | 'terminator',
      x: n.x,
      y: n.y,
      width: n.width,
      height: n.height,
      label: n.name,
      inkStrokes: [],
    });
    const geom = computeEdgeGeometry(toGeomNode(src), toGeomNode(tgt), sSide, tSide);
    pathD = geom.pathD;
    arrowPolygon = [...geom.arrowPolygon];
    labelPos = geom.midpoint;
  }

  return {
    id: conn.id,
    sourceId: conn.sourceID,
    targetId: conn.targetID,
    pathD,
    arrowPolygon,
    label: typeof conn.label === 'string' && conn.label.trim() ? conn.label.trim() : undefined,
    labelPos,
    dashed,
    strokeColor,
  };
}

/** 兼容解析 v2 MultiCanvasProject 与 v1 FlowDefinition 导出 JSON */
export function parseReferenceProjectJson(
  rawText: string,
): { ok: true; project: MultiCanvasProject } | { ok: false; message: string } {
  const byteLen =
    typeof TextEncoder !== 'undefined'
      ? new TextEncoder().encode(rawText).byteLength
      : Buffer.byteLength(rawText, 'utf8');
  if (byteLen > MAX_REFERENCE_JSON_BYTES) {
    return { ok: false, message: 'JSON 文件超过 2 MB 上限，无法作为底图载入' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, message: 'JSON 格式无效，请导入从业务全景图导出的流程图 JSON' };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, message: 'JSON 根节点格式不正确' };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.version === 2 && Array.isArray(obj.sheets) && obj.sheets.length > 0) {
    return { ok: true, project: parsed as MultiCanvasProject };
  }
  if (Array.isArray(obj.nodes)) {
    const legacy = parsed as FlowDefinition;
    return {
      ok: true,
      project: {
        version: 2,
        id: legacy.id || 'imported_legacy',
        name: legacy.name || '导入的流程图',
        activeSheetId: 'sheet_1',
        sheets: [
          {
            id: 'sheet_1',
            name: legacy.name || '主流程',
            nodes: legacy.nodes,
            connectors: Array.isArray(legacy.connectors) ? legacy.connectors : [],
          },
        ],
      },
    };
  }
  return { ok: false, message: '未识别到有效的流程图页签或节点数据' };
}

/** 列出指定页签中的泳道清单（供导入弹窗按泳道勾选过滤） */
export function listSheetLanes(sheet: CanvasSheet): Array<{ id: string; name: string }> {
  if (!Array.isArray(sheet.nodes)) return [];
  return sheet.nodes
    .filter((n) => n.type === 'lane')
    .sort((a, b) => (a.position?.x ?? 0) - (b.position?.x ?? 0))
    .map((n) => ({
      id: n.id,
      name: (n.name || n.label || '未命名泳道').trim() || '未命名泳道',
    }));
}

/**
 * 将正式流程图项目指定页签转换为 /sketch 可高清渲染的只读讨论底图：
 * - 自动解析 parentId 链得到绝对坐标；
 * - 自动按最小外接泳道归属每个节点（与 src/utils/lanes.ts 口径一致）；
 * - 支持按 selectedLaneIds 局部载入指定泳道，便于复杂大图局部聚焦讨论。
 */
export function extractReferenceBackdrop(
  project: MultiCanvasProject,
  options: {
    sourceKind: 'server' | 'json';
    canvasId?: number | null;
    canvasName?: string;
    sheetId?: string;
    selectedLaneIds?: ReadonlySet<string> | null;
  },
): ReferenceFlowBackdrop | null {
  const sheets = Array.isArray(project.sheets) ? project.sheets : [];
  if (sheets.length === 0) return null;
  const sheet =
    sheets.find((s) => s.id === (options.sheetId || project.activeSheetId)) ?? sheets[0];
  if (!sheet || !Array.isArray(sheet.nodes)) return null;

  const rawById = new Map<string, FlowDefinition['nodes'][number]>();
  for (const n of sheet.nodes) {
    if (n && typeof n.id === 'string') rawById.set(n.id, n);
  }

  // 解析父子链绝对坐标（带环防护）
  const absPosCache = new Map<string, { x: number; y: number }>();
  const resolveAbsPos = (nodeId: string): { x: number; y: number } => {
    const cached = absPosCache.get(nodeId);
    if (cached) return cached;
    let x = 0;
    let y = 0;
    let curId: string | undefined = nodeId;
    const visited = new Set<string>();
    while (curId && !visited.has(curId)) {
      visited.add(curId);
      const cur = rawById.get(curId);
      if (!cur) break;
      if (Number.isFinite(cur.position?.x)) x += cur.position.x;
      if (Number.isFinite(cur.position?.y)) y += cur.position.y;
      curId = cur.parentId;
    }
    const res = { x: roundCoord(x), y: roundCoord(y) };
    absPosCache.set(nodeId, res);
    return res;
  };

  const allLanes: ReferenceLane[] = [];
  for (const n of sheet.nodes) {
    if (n.type !== 'lane') continue;
    const pos = resolveAbsPos(n.id);
    const w = Number.isFinite(n.size?.width) && n.size.width > 0 ? n.size.width : 300;
    const h = Number.isFinite(n.size?.height) && n.size.height > 0 ? n.size.height : 560;
    const styleObj = (n.style ?? {}) as Record<string, unknown>;
    const bgColor = safeColor(
      n.backgroundColor ?? n.color ?? styleObj.backgroundColor ?? styleObj.background,
      '#f8fafc',
    );
    allLanes.push({
      id: n.id,
      name: (n.name || n.label || '未命名泳道').trim() || '未命名泳道',
      x: pos.x,
      y: pos.y,
      width: roundCoord(w),
      height: roundCoord(h),
      bgColor,
    });
  }
  allLanes.sort((a, b) => a.x - b.x || a.y - b.y);

  const filterByLanes =
    options.selectedLaneIds && options.selectedLaneIds.size > 0 && allLanes.length > 0
      ? options.selectedLaneIds
      : null;
  const keptLanes = filterByLanes
    ? allLanes.filter((l) => filterByLanes.has(l.id))
    : allLanes;

  const findLaneForRect = (
    x: number,
    y: number,
    w: number,
    h: number,
  ): ReferenceLane | null => {
    const cx = x + w / 2;
    const cy = y + h / 2;
    let best: ReferenceLane | null = null;
    let smallestArea = Number.POSITIVE_INFINITY;
    for (const lane of allLanes) {
      if (cx < lane.x || cx >= lane.x + lane.width || cy < lane.y || cy >= lane.y + lane.height) {
        continue;
      }
      const area = lane.width * lane.height;
      if (area < smallestArea || (area === smallestArea && best && lane.id < best.id)) {
        smallestArea = area;
        best = lane;
      }
    }
    return best;
  };

  const groups: ReferenceNode[] = [];
  const nodes: ReferenceNode[] = [];
  const keptNodeMap = new Map<string, ReferenceNode>();

  for (const n of sheet.nodes) {
    if (n.type === 'lane') continue;
    const pos = resolveAbsPos(n.id);
    const defaultW = n.type === 'decision' ? 140 : n.type === 'group' ? 300 : 160;
    const defaultH = n.type === 'decision' ? 84 : n.type === 'group' ? 200 : 54;
    const w = Number.isFinite(n.size?.width) && n.size.width > 0 ? n.size.width : defaultW;
    const h = Number.isFinite(n.size?.height) && n.size.height > 0 ? n.size.height : defaultH;
    const lane = findLaneForRect(pos.x, pos.y, w, h);

    if (filterByLanes && (!lane || !filterByLanes.has(lane.id))) {
      continue;
    }

    const styleObj = (n.style ?? {}) as Record<string, unknown>;
    const rawBg = n.backgroundColor ?? n.color ?? styleObj.backgroundColor ?? styleObj.background;
    const rawBorder = styleObj.borderColor;

    const item: ReferenceNode = {
      id: n.id,
      name: (n.name || n.label || '').trim() || (n.type === 'group' ? '分组' : '节点'),
      type: n.type,
      subType: n.subType,
      x: pos.x,
      y: pos.y,
      width: roundCoord(w),
      height: roundCoord(h),
      bgColor: typeof rawBg === 'string' && SAFE_HEX_COLOR_RE.test(rawBg.trim()) ? rawBg.trim() : undefined,
      borderColor:
        typeof rawBorder === 'string' && SAFE_HEX_COLOR_RE.test(rawBorder.trim())
          ? rawBorder.trim()
          : undefined,
      systemStatus: n.systemStatus,
      isDeprecated: Boolean(n.is_deprecated),
      laneId: lane?.id ?? null,
      laneName: lane?.name ?? null,
    };

    if (n.type === 'group') {
      groups.push(item);
    } else {
      nodes.push(item);
      keptNodeMap.set(item.id, item);
    }
  }

  const edges: ReferenceEdge[] = [];
  const rawConnectors = Array.isArray(sheet.connectors) ? sheet.connectors : [];
  for (const conn of rawConnectors) {
    if (!conn || typeof conn.id !== 'string') continue;
    const src = keptNodeMap.get(conn.sourceID);
    const tgt = keptNodeMap.get(conn.targetID);
    if (!src || !tgt) continue;
    edges.push(buildEdgeVisual(conn, src, tgt));
  }

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  const expand = (x: number, y: number, w: number, h: number) => {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x + w > maxX) maxX = x + w;
    if (y + h > maxY) maxY = y + h;
  };
  for (const l of keptLanes) expand(l.x, l.y, l.width, l.height);
  for (const g of groups) expand(g.x, g.y, g.width, g.height);
  for (const n of nodes) expand(n.x, n.y, n.width, n.height);

  if (!Number.isFinite(minX)) {
    return null;
  }

  return {
    sourceKind: options.sourceKind,
    canvasId: options.canvasId ?? null,
    canvasName: (options.canvasName || project.name || '已有流程图').trim(),
    sheetId: sheet.id,
    sheetName: (sheet.name || '主流程').trim(),
    lanes: keptLanes,
    groups,
    nodes,
    edges,
    bounds: {
      minX: roundCoord(minX),
      minY: roundCoord(minY),
      maxX: roundCoord(maxX),
      maxY: roundCoord(maxY),
    },
  };
}

/** 节点配色解析（与主画布 CustomNode 现状底色 + 自定义角色边框共存口径一致） */
export function resolveReferenceNodeStyle(node: ReferenceNode): {
  fill: string;
  stroke: string;
  strokeDasharray?: string;
  textColor: string;
} {
  if (node.type === 'text') {
    return { fill: 'none', stroke: 'none', textColor: '#334155' };
  }
  if (node.type === 'terminator') {
    const isEnd = node.subType === 'end';
    return {
      fill: node.bgColor ?? (isEnd ? '#fff1f2' : '#ecfdf5'),
      stroke: node.borderColor ?? (isEnd ? '#e11d48' : '#059669'),
      textColor: isEnd ? '#9f1239' : '#065f46',
    };
  }
  if (node.systemStatus === 'present') {
    return {
      fill: '#dcfce7',
      stroke: node.borderColor ?? '#16a34a',
      textColor: '#14532d',
    };
  }
  if (node.systemStatus === 'absent' || node.systemStatus === 'trace') {
    return {
      fill: '#f1f5f9',
      stroke: node.borderColor ?? '#64748b',
      strokeDasharray: '6 4',
      textColor: '#334155',
    };
  }
  if (node.type === 'decision') {
    return {
      fill: node.bgColor ?? '#fffbeb',
      stroke: node.borderColor ?? '#d97706',
      textColor: '#92400e',
    };
  }
  return {
    fill: node.bgColor ?? '#ffffff',
    stroke: node.borderColor ?? '#3b82f6',
    textColor: '#1e293b',
  };
}

/** 将标签按节点宽度简单折行（最多 2 行，兼容 SVG 屏幕渲染与离线 PNG 导出） */
export function wrapReferenceLabel(label: string, width: number): string[] {
  const trimmed = label.trim();
  if (!trimmed) return [];
  const maxCharsPerLine = Math.max(4, Math.floor((width - 18) / 12));
  if (trimmed.length <= maxCharsPerLine) return [trimmed];
  const line1 = trimmed.slice(0, maxCharsPerLine);
  const rest = trimmed.slice(maxCharsPerLine);
  const line2 =
    rest.length > maxCharsPerLine ? `${rest.slice(0, Math.max(1, maxCharsPerLine - 1))}…` : rest;
  return [line1, line2];
}

/** 构造离线 PNG 导出用的底图 SVG 片段（严守 XML 转义与安全色值） */
export function renderReferenceBackdropSvg(
  backdrop: ReferenceFlowBackdrop,
  opacity = 1,
): string {
  const clampedOp = Math.min(1, Math.max(0, Number.isFinite(opacity) ? opacity : 1));
  if (clampedOp <= 0) return '';

  const parts: string[] = [];

  // 1. 泳道层
  for (const lane of backdrop.lanes) {
    const headerH = Math.min(40, Math.max(28, Math.round(lane.height * 0.08)));
    parts.push(
      `<g>` +
        `<rect x="${lane.x}" y="${lane.y}" width="${lane.width}" height="${lane.height}" fill="${lane.bgColor}" stroke="#cbd5e1" stroke-width="1.5" />` +
        `<rect x="${lane.x}" y="${lane.y}" width="${lane.width}" height="${headerH}" fill="rgba(15, 23, 42, 0.04)" stroke="#cbd5e1" stroke-width="1" />` +
        `<text x="${roundCoord(lane.x + lane.width / 2)}" y="${roundCoord(lane.y + headerH / 2 + 5)}" text-anchor="middle" font-family="Microsoft YaHei, PingFang SC, sans-serif" font-size="14" font-weight="700" fill="#334155">${escapeXmlSafe(lane.name)}</text>` +
      `</g>`,
    );
  }

  // 2. 分组层
  for (const grp of backdrop.groups) {
    parts.push(
      `<g>` +
        `<rect x="${grp.x}" y="${grp.y}" width="${grp.width}" height="${grp.height}" rx="10" ry="10" fill="rgba(241, 245, 249, 0.45)" stroke="#94a3b8" stroke-width="1.5" stroke-dasharray="6 4" />` +
        `<text x="${roundCoord(grp.x + 12)}" y="${roundCoord(grp.y + 20)}" font-family="Microsoft YaHei, PingFang SC, sans-serif" font-size="12" font-weight="600" fill="#475569">${escapeXmlSafe(grp.name)}</text>` +
      `</g>`,
    );
  }

  // 3. 连线层
  for (const edge of backdrop.edges) {
    const arrowPts = edge.arrowPolygon.map((p) => `${roundCoord(p.x)},${roundCoord(p.y)}`).join(' ');
    const dashAttr = edge.dashed ? ' stroke-dasharray="6 4"' : '';
    let labelSvg = '';
    if (edge.label && edge.labelPos) {
      const pillW = Math.max(28, Math.min(140, edge.label.length * 12 + 12));
      labelSvg =
        `<rect x="${roundCoord(edge.labelPos.x - pillW / 2)}" y="${roundCoord(edge.labelPos.y - 10)}" width="${pillW}" height="20" rx="4" fill="#ffffff" stroke="#e2e8f0" stroke-width="1" />` +
        `<text x="${edge.labelPos.x}" y="${roundCoord(edge.labelPos.y + 4)}" text-anchor="middle" font-family="Microsoft YaHei, PingFang SC, sans-serif" font-size="11.5" fill="#475569">${escapeXmlSafe(edge.label)}</text>`;
    }
    parts.push(
      `<g>` +
        `<path d="${edge.pathD}" fill="none" stroke="${edge.strokeColor}" stroke-width="1.8"${dashAttr} stroke-linecap="round" />` +
        `<polygon points="${arrowPts}" fill="${edge.strokeColor}" />` +
        labelSvg +
      `</g>`,
    );
  }

  // 4. 节点层
  for (const node of backdrop.nodes) {
    const st = resolveReferenceNodeStyle(node);
    const dashAttr = st.strokeDasharray ? ` stroke-dasharray="${st.strokeDasharray}"` : '';
    const opAttr = node.isDeprecated ? ' opacity="0.5"' : '';
    const cx = roundCoord(node.x + node.width / 2);
    const cy = roundCoord(node.y + node.height / 2);

    let shapeSvg = '';
    if (node.type === 'decision') {
      const pts = getNodeDiamondPoints(node)
        .map((p) => `${roundCoord(p.x)},${roundCoord(p.y)}`)
        .join(' ');
      shapeSvg = `<polygon points="${pts}" fill="${st.fill}" stroke="${st.stroke}" stroke-width="2"${dashAttr} stroke-linejoin="round" />`;
    } else if (node.type === 'terminator') {
      const rx = roundCoord(Math.min(node.width, node.height) / 2);
      shapeSvg = `<rect x="${node.x}" y="${node.y}" width="${node.width}" height="${node.height}" rx="${rx}" ry="${rx}" fill="${st.fill}" stroke="${st.stroke}" stroke-width="2"${dashAttr} />`;
    } else if (node.type !== 'text') {
      shapeSvg = `<rect x="${node.x}" y="${node.y}" width="${node.width}" height="${node.height}" rx="8" ry="8" fill="${st.fill}" stroke="${st.stroke}" stroke-width="2"${dashAttr} />`;
    }

    const lines = wrapReferenceLabel(node.name, node.width);
    const textDecoration = node.isDeprecated ? ' text-decoration="line-through"' : '';
    const textSvg = lines
      .map((line, idx) => {
        const y =
          lines.length === 1
            ? roundCoord(cy + 4.5)
            : roundCoord(cy - 3 + idx * 15);
        return `<text x="${cx}" y="${y}" text-anchor="middle" font-family="Microsoft YaHei, PingFang SC, sans-serif" font-size="12.5" font-weight="600" fill="${st.textColor}"${textDecoration}>${escapeXmlSafe(line)}</text>`;
      })
      .join('');

    parts.push(`<g${opAttr}>${shapeSvg}${textSvg}</g>`);
  }

  return `<g id="reference-flow-backdrop" opacity="${clampedOp}">${parts.join('')}</g>`;
}

/**
 * 纯几何自动生成「本场讨论改动位置摘要」：
 * 依据手绘笔迹与新增草稿节点落点，按泳道汇总涉及的原节点及新增草框，方便散会回电脑对照精修正式画布。
 */
export function computeDiscussionChangeSummary(
  backdrop: ReferenceFlowBackdrop,
  doc: Pick<SketchDocument, 'nodes' | 'freeStrokes'>,
  proximityPad = 56,
): DiscussionChangeSummary {
  const laneMap = new Map<string, LaneChangeSummary>();
  const ensureLane = (laneId: string | null, laneName: string): LaneChangeSummary => {
    const key = laneId ?? '__none__';
    let entry = laneMap.get(key);
    if (!entry) {
      entry = {
        laneId,
        laneName,
        annotatedNodes: [],
        addedSketchNodes: [],
        freeAnnotationCount: 0,
      };
      laneMap.set(key, entry);
    }
    return entry;
  };

  const findLaneAt = (cx: number, cy: number): ReferenceLane | null => {
    for (const l of backdrop.lanes) {
      if (cx >= l.x && cx <= l.x + l.width && cy >= l.y && cy <= l.y + l.height) {
        return l;
      }
    }
    return null;
  };

  const nodeHitMap = new Map<string, { node: ReferenceNode; hits: number }>();

  const rectIntersectsNode = (
    box: { minX: number; minY: number; maxX: number; maxY: number },
    refNode: ReferenceNode,
    pad: number,
  ): boolean => {
    return !(
      box.maxX < refNode.x - pad ||
      box.minX > refNode.x + refNode.width + pad ||
      box.maxY < refNode.y - pad ||
      box.minY > refNode.y + refNode.height + pad
    );
  };

  for (const s of doc.freeStrokes) {
    if (s.points.length === 0) continue;
    let minX = Number.POSITIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const p of s.points) {
      if (p.x < minX) minX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.x > maxX) maxX = p.x;
      if (p.y > maxY) maxY = p.y;
    }
    const box = { minX, minY, maxX, maxY };
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;

    let hitAnyNode = false;
    for (const refNode of backdrop.nodes) {
      if (rectIntersectsNode(box, refNode, proximityPad)) {
        const cur = nodeHitMap.get(refNode.id);
        if (cur) cur.hits++;
        else nodeHitMap.set(refNode.id, { node: refNode, hits: 1 });
        hitAnyNode = true;
      }
    }
    const lane = findLaneAt(cx, cy);
    const laneEntry = ensureLane(lane?.id ?? null, lane?.name ?? '泳道外 / 全局区域');
    if (!hitAnyNode) {
      laneEntry.freeAnnotationCount++;
    }
  }

  for (const { node, hits } of nodeHitMap.values()) {
    const laneEntry = ensureLane(node.laneId, node.laneName ?? '泳道外 / 全局区域');
    laneEntry.annotatedNodes.push({
      nodeId: node.id,
      nodeName: node.name,
      hitCount: hits,
    });
  }

  for (const sn of doc.nodes) {
    const cx = sn.x + sn.width / 2;
    const cy = sn.y + sn.height / 2;
    const lane = findLaneAt(cx, cy);
    const laneEntry = ensureLane(lane?.id ?? null, lane?.name ?? '泳道外 / 全局区域');
    laneEntry.addedSketchNodes.push({ label: sn.label, type: sn.type });
  }

  // 按原泳道顺序输出，未归属泳道放最后
  const laneOrder = new Map<string, number>();
  backdrop.lanes.forEach((l, idx) => laneOrder.set(l.id, idx));
  const lanes = Array.from(laneMap.values())
    .filter(
      (l) =>
        l.annotatedNodes.length > 0 ||
        l.addedSketchNodes.length > 0 ||
        l.freeAnnotationCount > 0,
    )
    .sort((a, b) => {
      const oa = a.laneId ? (laneOrder.get(a.laneId) ?? 9999) : 10000;
      const ob = b.laneId ? (laneOrder.get(b.laneId) ?? 9999) : 10000;
      return oa - ob;
    });

  const mdLines: string[] = [
    `【白板讨论改动位置清单】${backdrop.canvasName} · ${backdrop.sheetName}`,
  ];
  if (lanes.length === 0) {
    mdLines.push('（当前尚未在底图上绘制标注或新增节点）');
  } else {
    for (const l of lanes) {
      mdLines.push(`\n■ ${l.laneName}`);
      for (const n of l.annotatedNodes) {
        mdLines.push(`  - 原节点「${n.nodeName}」附近有 ${n.hitCount} 处圈改/批注`);
      }
      if (l.addedSketchNodes.length > 0) {
        const names = l.addedSketchNodes.map((n) => n.label).join('、');
        mdLines.push(`  - 新增 ${l.addedSketchNodes.length} 个草稿节点：${names}`);
      }
      if (l.freeAnnotationCount > 0) {
        mdLines.push(`  - 泳道空白区另有 ${l.freeAnnotationCount} 笔手写批注`);
      }
    }
  }

  return {
    totalAnnotations: doc.freeStrokes.length,
    totalAddedNodes: doc.nodes.length,
    lanes,
    markdown: mdLines.join('\n'),
  };
}
