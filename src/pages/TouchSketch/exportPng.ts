// /sketch 离线 SVG → Canvas toBlob 高清 PNG 导出模块
// 严格对齐 docs/规划/触控手绘白板/方案_20261229_v0.6.md §3.4 & §6 P2
// 与屏幕 SVG 渲染 100% 共用 src/utils/sketchGeometry.ts 纯几何计算

import {
  DEFAULT_STROKE_COLOR,
  DEFAULT_STROKE_WIDTH,
  SAFE_HEX_COLOR_RE,
  type SketchDocument,
  type SketchNode,
  type SketchPoint,
  type SketchStroke,
} from '../../types/sketch.ts';
import {
  computeContentBounds,
  computeEdgeGeometry,
  getNodeDiamondPoints,
  roundCoord,
} from '../../utils/sketchGeometry.ts';
import {
  renderReferenceBackdropSvg,
  type ReferenceFlowBackdrop,
} from './referenceFlow.ts';

export const PNG_MAX_DIMENSION = 8192;
export const PNG_MAX_PIXELS = 16_000_000;
export const PNG_DEFAULT_PADDING = 48;

export interface BuiltSvgArtifact {
  svg: string;
  width: number;
  height: number;
  minX: number;
  minY: number;
}

export type ExportPngResult =
  | { ok: true; width: number; height: number; scale: number; bytes: number; retried: boolean }
  | { ok: false; reason: 'empty_document' | 'render_failed' | 'download_failed'; message: string };

export interface ExportPngDeps {
  renderSvgToBlob?: (svg: string, targetWidth: number, targetHeight: number) => Promise<Blob | null>;
  triggerDownload?: (blob: Blob, filename: string) => void;
  /** 可选讨论底图（导出时与手绘标注/新增节点合成为一张完整高清 PNG） */
  backdrop?: ReferenceFlowBackdrop | null;
  backdropOpacity?: number;
}

/** 过滤 XML 1.0 禁止的控制字符并严格执行 XML 实体转义（严禁 innerHTML / outerHTML） */
export function escapeXml(text: string): string {
  // 保留合法空白(\t \n \r)、中文及补充平面字符，剔除 XML 1.0 禁止控制字符与非字符 U+FFFE/U+FFFF
  // eslint-disable-next-line no-control-regex
  const xmlSafe = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '');
  return xmlSafe
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function sanitizeHexColor(color: string, fallback = DEFAULT_STROKE_COLOR): string {
  return SAFE_HEX_COLOR_RE.test(color) ? color : fallback;
}

/** 根据 8192 边长上限与 16M 总像素上限等比计算安全像素缩放倍率（极端大跨度不因固定下限反弹越界） */
export function computeExportScale(
  width: number,
  height: number,
  preferredRatio = 2,
): number {
  const safeW = Number.isFinite(width) && width > 0 ? width : 1;
  const safeH = Number.isFinite(height) && height > 0 ? height : 1;
  const base = Number.isFinite(preferredRatio) && preferredRatio > 0 ? preferredRatio : 2;
  const maxByDim = Math.min(PNG_MAX_DIMENSION / safeW, PNG_MAX_DIMENSION / safeH);
  const maxByArea = Math.sqrt(PNG_MAX_PIXELS / (safeW * safeH));
  const clamped = Math.min(base, maxByDim, maxByArea);
  if (!Number.isFinite(clamped) || clamped <= 0) {
    return 0;
  }
  // 常规范围向下取整到 4 位小数；若极端大跨度下取整归零则保留未量化安全倍率 clamped（绝不抬高下限）
  const floored = Math.floor(clamped * 10000) / 10000;
  return floored > 0 ? floored : clamped;
}

/** 统一计算并复核最终整数像素尺寸，保证严守 1..8192 边长与 <= 16M 总像素不变量 */
function computeSafeTargetDimensions(
  width: number,
  height: number,
  scale: number,
): { width: number; height: number } {
  const rawW = Number.isFinite(width * scale) ? Math.floor(width * scale) : 1;
  const rawH = Number.isFinite(height * scale) ? Math.floor(height * scale) : 1;
  let w = Math.max(1, Math.min(PNG_MAX_DIMENSION, rawW));
  let h = Math.max(1, Math.min(PNG_MAX_DIMENSION, rawH));
  if (w * h > PNG_MAX_PIXELS) {
    const shrink = Math.sqrt(PNG_MAX_PIXELS / (w * h));
    w = Math.max(1, Math.floor(w * shrink));
    h = Math.max(1, Math.floor(h * shrink));
  }
  return { width: w, height: h };
}

function formatStrokePathD(points: readonly SketchPoint[], offsetX = 0, offsetY = 0): string {
  const finitePts = points.filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y));
  if (finitePts.length === 0) return '';
  if (finitePts.length === 1) {
    const x = roundCoord(finitePts[0].x + offsetX);
    const y = roundCoord(finitePts[0].y + offsetY);
    return `M ${x} ${y} L ${roundCoord(x + 0.1)} ${y}`;
  }
  const cmds: string[] = [];
  for (let i = 0; i < finitePts.length; i++) {
    const x = roundCoord(finitePts[i].x + offsetX);
    const y = roundCoord(finitePts[i].y + offsetY);
    cmds.push(`${i === 0 ? 'M' : 'L'} ${x} ${y}`);
  }
  return cmds.join(' ');
}

function renderStrokeElement(stroke: SketchStroke, offsetX = 0, offsetY = 0): string {
  const d = formatStrokePathD(stroke.points, offsetX, offsetY);
  if (!d) return '';
  const color = sanitizeHexColor(stroke.color, DEFAULT_STROKE_COLOR);
  const width =
    Number.isFinite(stroke.width) && stroke.width > 0
      ? Math.min(40, Math.max(0.5, roundCoord(stroke.width)))
      : DEFAULT_STROKE_WIDTH;
  return `<path d="${d}" fill="none" stroke="${color}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round" />`;
}

function renderNodeElement(node: SketchNode): string {
  const x = roundCoord(node.x);
  const y = roundCoord(node.y);
  const w = roundCoord(node.width);
  const h = roundCoord(node.height);
  const cx = roundCoord(node.x + node.width / 2);
  const cy = roundCoord(node.y + node.height / 2);

  let shapeSvg = '';
  let labelColor = '#1f2937';
  if (node.type === 'decision') {
    const pts = getNodeDiamondPoints(node)
      .map((p) => `${roundCoord(p.x)},${roundCoord(p.y)}`)
      .join(' ');
    shapeSvg = `<polygon points="${pts}" fill="#fffbeb" stroke="#d97706" stroke-width="2.5" stroke-linejoin="round" />`;
    labelColor = '#92400e';
  } else if (node.type === 'terminator') {
    const isEnd = node.subType === 'end';
    const fill = isEnd ? '#fef2f2' : '#f0fdf4';
    const stroke = isEnd ? '#dc2626' : '#16a34a';
    labelColor = isEnd ? '#991b1b' : '#166534';
    const rx = roundCoord(Math.min(w, h) / 2);
    shapeSvg = `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" ry="${rx}" fill="${fill}" stroke="${stroke}" stroke-width="2.5" />`;
  } else {
    shapeSvg = `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" ry="10" fill="#ffffff" stroke="#0f766e" stroke-width="2.5" />`;
  }

  const parts: string[] = [shapeSvg];
  const hasInk = node.inkStrokes.length > 0;
  if (node.label.trim() !== '') {
    const labelY = hasInk ? roundCoord(node.y + 18) : roundCoord(cy + 5);
    const fontSize = hasInk ? 12 : 15;
    const opacity = hasInk ? '0.55' : '0.92';
    parts.push(
      `<text x="${cx}" y="${labelY}" text-anchor="middle" font-family="Microsoft YaHei, PingFang SC, sans-serif" font-size="${fontSize}" font-weight="600" fill="${labelColor}" opacity="${opacity}">${escapeXml(node.label)}</text>`,
    );
  }
  for (const s of node.inkStrokes) {
    const el = renderStrokeElement(s, node.x, node.y);
    if (el) parts.push(el);
  }
  return `<g>${parts.join('')}</g>`;
}

/** 构造离线导出用独立 SVG 字符串（天然兼容负坐标、包含全部连线箭头及可选讨论底图） */
export function buildSketchSvgString(
  doc: Pick<SketchDocument, 'title' | 'nodes' | 'edges' | 'freeStrokes'>,
  padding = PNG_DEFAULT_PADDING,
  backdropOpts?: { backdrop?: ReferenceFlowBackdrop | null; backdropOpacity?: number },
): BuiltSvgArtifact | null {
  const activeBackdrop =
    backdropOpts?.backdrop && (backdropOpts.backdropOpacity ?? 1) > 0
      ? backdropOpts.backdrop
      : null;
  if (doc.nodes.length === 0 && doc.freeStrokes.length === 0 && !activeBackdrop) {
    return null;
  }
  const sketchBounds = computeContentBounds(doc, padding);
  let minX = sketchBounds ? sketchBounds.minX : Number.POSITIVE_INFINITY;
  let minY = sketchBounds ? sketchBounds.minY : Number.POSITIVE_INFINITY;
  let maxX = sketchBounds ? sketchBounds.maxX : Number.NEGATIVE_INFINITY;
  let maxY = sketchBounds ? sketchBounds.maxY : Number.NEGATIVE_INFINITY;
  if (activeBackdrop) {
    minX = Math.min(minX, activeBackdrop.bounds.minX - padding);
    minY = Math.min(minY, activeBackdrop.bounds.minY - padding);
    maxX = Math.max(maxX, activeBackdrop.bounds.maxX + padding);
    maxY = Math.max(maxY, activeBackdrop.bounds.maxY + padding);
  }
  if (!Number.isFinite(minX) || !Number.isFinite(minY)) return null;
  const width = Math.max(1, Math.ceil(maxX - minX));
  const height = Math.max(1, Math.ceil(maxY - minY));

  const nodeMap = new Map<string, SketchNode>();
  for (const n of doc.nodes) nodeMap.set(n.id, n);

  const edgeEls: string[] = [];
  for (const edge of doc.edges) {
    const src = nodeMap.get(edge.sourceId);
    const tgt = nodeMap.get(edge.targetId);
    if (!src || !tgt) continue;
    const geom = computeEdgeGeometry(src, tgt, edge.sourceSide, edge.targetSide);
    const arrowPts = geom.arrowPolygon
      .map((p) => `${roundCoord(p.x)},${roundCoord(p.y)}`)
      .join(' ');
    edgeEls.push(
      `<g><path d="${geom.pathD}" fill="none" stroke="#475569" stroke-width="2.5" stroke-linecap="round" /><polygon points="${arrowPts}" fill="#475569" /></g>`,
    );
  }

  const nodeEls = doc.nodes.map(renderNodeElement);
  const freeEls = doc.freeStrokes
    .map((s) => renderStrokeElement(s, 0, 0))
    .filter((el) => el !== '');
  const backdropSvg = activeBackdrop
    ? renderReferenceBackdropSvg(activeBackdrop, backdropOpts?.backdropOpacity ?? 1)
    : '';

  const roundedMinX = roundCoord(minX);
  const roundedMinY = roundCoord(minY);
  const titleTag = doc.title.trim() ? `<title>${escapeXml(doc.title.trim())}</title>` : '';

  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${roundedMinX} ${roundedMinY} ${width} ${height}">`,
    titleTag,
    `<rect x="${roundedMinX}" y="${roundedMinY}" width="${width}" height="${height}" fill="#ffffff" />`,
    backdropSvg,
    `<g id="sketch-edges">${edgeEls.join('')}</g>`,
    `<g id="sketch-nodes">${nodeEls.join('')}</g>`,
    `<g id="sketch-free-strokes">${freeEls.join('')}</g>`,
    `</svg>`,
  ].join('');

  return { svg, width, height, minX: roundedMinX, minY: roundedMinY };
}

async function defaultRenderSvgToBlob(
  svg: string,
  targetWidth: number,
  targetHeight: number,
): Promise<Blob | null> {
  if (typeof document === 'undefined' || typeof URL === 'undefined') {
    return null;
  }
  const svgBlob = new Blob([svg], { type: 'image/svg+xml;charset=utf-8' });
  const objectUrl = URL.createObjectURL(svgBlob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('svg_image_decode_failed'));
      el.src = objectUrl;
    });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(targetWidth));
    canvas.height = Math.max(1, Math.round(targetHeight));
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const pngBlob = await new Promise<Blob | null>((resolve) => {
      try {
        canvas.toBlob((blob) => resolve(blob), 'image/png');
      } catch {
        resolve(null);
      }
    });
    return pngBlob;
  } catch {
    return null;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function defaultTriggerDownload(blob: Blob, filename: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return;
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
}

function buildSafeFilename(title: string): string {
  const base = (title.trim() || '手绘白板草稿')
    .replace(/[\\/:*?"<>|]/g, '_')
    .slice(0, 60);
  const now = new Date();
  const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}_${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}`;
  return `${base}_${stamp}.png`;
}

function isValidPngBlob(blob: Blob | null): blob is Blob {
  return Boolean(blob && blob.size > 0 && blob.type === 'image/png');
}

/** 异步导出 PNG（优先 canvas.toBlob，校验非空 image/png，失败自动降半缩放重试 1 次） */
export async function exportSketchToPng(
  doc: Pick<SketchDocument, 'title' | 'nodes' | 'edges' | 'freeStrokes'>,
  deps: ExportPngDeps = {},
): Promise<ExportPngResult> {
  const built = buildSketchSvgString(doc, PNG_DEFAULT_PADDING, {
    backdrop: deps.backdrop,
    backdropOpacity: deps.backdropOpacity,
  });
  if (!built) {
    return {
      ok: false,
      reason: 'empty_document',
      message: '画布为空，请先绘制节点或涂鸦后再导出 PNG',
    };
  }

  const renderFn = deps.renderSvgToBlob ?? defaultRenderSvgToBlob;
  const downloadFn = deps.triggerDownload ?? defaultTriggerDownload;

  const firstScale = computeExportScale(built.width, built.height, 2);
  let chosenScale = firstScale;
  let targetDims = computeSafeTargetDimensions(built.width, built.height, firstScale);
  let retried = false;

  let blob: Blob | null = null;
  try {
    blob = await renderFn(built.svg, targetDims.width, targetDims.height);
  } catch {
    blob = null;
  }

  if (!isValidPngBlob(blob)) {
    retried = true;
    const halfRaw = firstScale * 0.5;
    const halfFloored = Math.floor(halfRaw * 10000) / 10000;
    chosenScale = halfFloored > 0 ? halfFloored : halfRaw;
    targetDims = computeSafeTargetDimensions(built.width, built.height, chosenScale);
    try {
      blob = await renderFn(built.svg, targetDims.width, targetDims.height);
    } catch {
      blob = null;
    }
  }

  if (!isValidPngBlob(blob)) {
    return {
      ok: false,
      reason: 'render_failed',
      message: '离线 PNG 渲染失败（降分辨率重试仍未生成有效图片），已保留原草稿',
    };
  }

  try {
    downloadFn(blob, buildSafeFilename(doc.title));
  } catch {
    return {
      ok: false,
      reason: 'download_failed',
      message: '浏览器触发 PNG 下载失败，已保留原草稿',
    };
  }

  return {
    ok: true,
    width: targetDims.width,
    height: targetDims.height,
    scale: chosenScale,
    bytes: blob.size,
    retried,
  };
}
