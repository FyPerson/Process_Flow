// 画布导出图片工具：基于 html-to-image
//   - exportCanvasAsPng / Jpg / Svg —— 把当前 React Flow 视图截屏为图片下载
//
// 关键约束：
//   1. 截屏目标是 .react-flow__viewport（含所有节点/连线），不是 .react-flow（会带上 Controls/MiniMap/工具栏）
//   2. 调用前 caller 应先 fitView()，否则只截到当前 viewport 可见部分；本工具不直接调 fitView（避免依赖 react-flow 实例）
//   3. 文件名格式：${canvasName}-${YYYYMMDD-HHmm}.{ext}，canvasName 经 safeName 过滤
//   4. 背景色默认 '#ffffff'，避免透明背景在 PNG/JPG 上看起来异常

import { toPng, toJpeg, toSvg } from 'html-to-image';
import {
  SYSTEM_STATUS_COLORS,
  SYSTEM_STATUS_OPTIONS,
  type SystemStatusCounts,
} from './systemStatus';

const VIEWPORT_SELECTOR = '.react-flow__viewport';

// v1.18.5 #38：html-to-image 性能优化（默认对所有调用生效）
//   - skipFonts: true —— 跳过 fontEmbed（默认 fontEmbed 会下载嵌入所有 @font-face 资源，4 节点画布 5s 的主因）
//   - cacheBust: false —— 不在 url 上加时间戳，允许浏览器缓存命中（@xyflow CSS / 图标）
//   - pixelRatio 1.5 —— 清晰度仍 > 1x（普通屏幕够用），耗时较 2x 砍约 40%
//
// 后续如需"高清渠道"再做时分场景：默认快速 1.5x，用户长按下拉给"高清 2x"选项
const HTML_TO_IMAGE_PERF_OPTS = {
  skipFonts: true,
  cacheBust: false,
};

/** 文件名安全字符过滤：Windows/Linux 文件系统不允许的字符替换为 _，长度上限 80 */
export function safeFilename(name: string): string {
  return (name || 'canvas')
    .replace(/[\\/:*?"<>|]+/g, '_')
    .slice(0, 80);
}

/** 时间戳格式 YYYYMMDD-HHmm（不含秒，避免 1 分钟内多次导出文件名相同 — 1 分钟内重复属低概率） */
export function formatExportTimestamp(d: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    d.getFullYear() +
    pad(d.getMonth() + 1) +
    pad(d.getDate()) +
    '-' +
    pad(d.getHours()) +
    pad(d.getMinutes())
  );
}

/** 构造完整导出文件名 */
export function buildExportFilename(
  canvasName: string,
  ext: 'png' | 'jpg' | 'svg',
  options?: { withLegend?: boolean },
): string {
  const legendSuffix = options?.withLegend ? '-含图例' : '';
  return `${safeFilename(canvasName)}${legendSuffix}-${formatExportTimestamp()}.${ext}`;
}

/** 触发浏览器下载 data URL（不在 DOM 留 a 标签） */
function triggerDownloadFromDataUrl(dataUrl: string, filename: string): void {
  const a = document.createElement('a');
  a.href = dataUrl;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
}

/** 查找 React Flow viewport 节点；找不到抛错（caller 应在画布加载后调用） */
function getViewportElement(): HTMLElement {
  const el = document.querySelector(VIEWPORT_SELECTOR) as HTMLElement | null;
  if (!el) {
    throw new Error(`未找到画布元素 (${VIEWPORT_SELECTOR})，请确认画布已加载`);
  }
  return el;
}

export interface ExportImageOptions {
  /** 背景色，默认 '#ffffff'；SVG 传 null 可保持透明 */
  backgroundColor?: string | null;
  /** 设备像素比，默认 1.5 */
  pixelRatio?: number;
  /** 截图前钩子：调用方在此调 fitView() 并 await 一帧让 viewport transform 稳定 */
  beforeCapture?: () => Promise<void> | void;
  /** v1.22.0 3C：可选在导出 PNG 右下角合成「系统现状」图例卡（不影响泳道 1:1 导出） */
  legendCounts?: SystemStatusCounts | null;
}

export interface LegendOverlayLayout {
  scale: number;
  canvasWidth: number;
  canvasHeight: number;
  footerHeight: number;
  x: number;
  y: number;
  width: number;
  height: number;
  paddingX: number;
  paddingY: number;
  radius: number;
}

const MAX_EXPORT_CANVAS_EDGE = 16384;
const MAX_EXPORT_CANVAS_PIXELS = 64_000_000;

/**
 * R4：计算 PNG 底部独立白色图例条的像素布局（纯函数）。
 * 在底部扩展独立留白放置图例卡，绝不遮挡原画布右下角任何节点或泳道。
 */
export function computeLegendOverlayLayout(
  imgWidth: number,
  imgHeight: number,
  pixelRatio: number,
): LegendOverlayLayout {
  const baseWidth = 256;
  const baseHeight = 96;
  const baseMargin = 16;
  const safeRatio = Number.isFinite(pixelRatio) && pixelRatio > 0 ? pixelRatio : 1.5;
  const adaptiveTarget = Math.min(2.2, Math.max(safeRatio, Math.min(imgWidth, imgHeight) / 960));
  const maxByWidth = Math.max(0.5, (imgWidth - 16) / baseWidth);
  const scale = Math.max(0.5, Math.min(adaptiveTarget, maxByWidth));

  const width = Math.round(baseWidth * scale);
  const height = Math.round(baseHeight * scale);
  const margin = Math.round(baseMargin * scale);
  const footerHeight = height + margin * 2;
  const canvasWidth = Math.max(imgWidth, width + margin * 2);
  const canvasHeight = imgHeight + footerHeight;

  return {
    scale,
    canvasWidth,
    canvasHeight,
    footerHeight,
    x: Math.max(margin, canvasWidth - width - margin),
    y: imgHeight + margin,
    width,
    height,
    paddingX: Math.round(14 * scale),
    paddingY: Math.round(11 * scale),
    radius: Math.round(10 * scale),
  };
}

function roundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('生成图例叠加层时加载画布图片失败'));
    img.src = src;
  });
}

async function composeLegendOntoPng(
  dataUrl: string,
  counts: SystemStatusCounts,
  pixelRatio: number,
  backgroundColor: string | null,
): Promise<string> {
  const img = await loadImage(dataUrl);
  const imgW = img.naturalWidth || img.width;
  const imgH = img.naturalHeight || img.height;
  if (!imgW || !imgH) {
    throw new Error('导出含图例 PNG 失败（画布尺寸无效），请改用普通「导出 PNG 图片」重试');
  }

  const layout = computeLegendOverlayLayout(imgW, imgH, pixelRatio);
  const {
    scale,
    canvasWidth,
    canvasHeight,
    x,
    y,
    width,
    height,
    paddingX,
    paddingY,
    radius,
  } = layout;

  if (
    canvasWidth > MAX_EXPORT_CANVAS_EDGE ||
    canvasHeight > MAX_EXPORT_CANVAS_EDGE ||
    canvasWidth * canvasHeight > MAX_EXPORT_CANVAS_PIXELS
  ) {
    throw new Error('当前画布过大，超出浏览器合成图例像素上限，请改用普通「导出 PNG 图片」');
  }

  const canvas = document.createElement('canvas');
  canvas.width = canvasWidth;
  canvas.height = canvasHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('当前浏览器无法初始化画布上下文，请改用普通「导出 PNG 图片」重试');
  }

  // 底色填充（含底部独立图例条）
  ctx.fillStyle = backgroundColor || '#ffffff';
  ctx.fillRect(0, 0, canvasWidth, canvasHeight);

  // 原画布内容原样绘制在上方，图例绝不遮挡原图任何节点
  ctx.drawImage(img, 0, 0, imgW, imgH);

  // 原图与底部图例条之间的柔和分隔线
  ctx.save();
  ctx.strokeStyle = '#ebf0f5';
  ctx.lineWidth = Math.max(1, Math.round(scale));
  ctx.beginPath();
  ctx.moveTo(0, imgH);
  ctx.lineTo(canvasWidth, imgH);
  ctx.stroke();
  ctx.restore();

  const fontFamily = "'Microsoft YaHei', 'PingFang SC', 'Segoe UI', sans-serif";

  // 卡片阴影与底板
  ctx.save();
  ctx.shadowColor = 'rgba(16, 24, 40, 0.08)';
  ctx.shadowBlur = 12 * scale;
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 3 * scale;
  roundedRectPath(ctx, x, y, width, height, radius);
  ctx.fillStyle = '#ffffff';
  ctx.fill();
  ctx.restore();

  // 卡片描边
  ctx.save();
  roundedRectPath(ctx, x, y, width, height, radius);
  ctx.strokeStyle = '#dde5ee';
  ctx.lineWidth = Math.max(1, scale);
  ctx.stroke();

  // 标题「系统现状」
  const titleFontSize = Math.round(12 * scale);
  const itemFontSize = Math.round(12 * scale);
  ctx.font = `600 ${titleFontSize}px ${fontFamily}`;
  ctx.fillStyle = '#182230';
  ctx.textBaseline = 'top';
  ctx.textAlign = 'left';
  ctx.fillText('系统现状', x + paddingX, y + paddingY);

  // 2x2 图例项网格
  const innerWidth = width - paddingX * 2;
  const colGap = 16 * scale;
  const colWidth = (innerWidth - colGap) / 2;
  const startY = y + paddingY + Math.round(24 * scale);
  const rowHeight = Math.round(24 * scale);
  const swatchSize = Math.round(12 * scale);
  const swatchRadius = Math.round(3 * scale);

  SYSTEM_STATUS_OPTIONS.forEach(({ value, label }, idx) => {
    const col = idx % 2;
    const row = Math.floor(idx / 2);
    const cellX = x + paddingX + col * (colWidth + colGap);
    const cellY = startY + row * rowHeight;
    const count = counts[value ?? 'unmarked'];
    const colorStyle = value ? SYSTEM_STATUS_COLORS[value] : null;

    // 色块
    const swatchY = cellY + Math.round((itemFontSize - swatchSize) / 2) + Math.round(1 * scale);
    ctx.save();
    roundedRectPath(ctx, cellX, swatchY, swatchSize, swatchSize, swatchRadius);
    ctx.fillStyle = colorStyle ? colorStyle.backgroundColor : '#ffffff';
    ctx.fill();
    ctx.strokeStyle = colorStyle ? colorStyle.borderColor : '#cbd5e1';
    ctx.lineWidth = Math.max(1, scale);
    if (colorStyle?.borderStyle === 'dashed') {
      ctx.setLineDash([3 * scale, 2 * scale]);
    }
    ctx.stroke();
    ctx.restore();

    // 标签
    ctx.font = `400 ${itemFontSize}px ${fontFamily}`;
    ctx.fillStyle = '#475467';
    ctx.textBaseline = 'top';
    ctx.textAlign = 'left';
    ctx.fillText(label, cellX + swatchSize + 6 * scale, cellY);

    // 计数（右对齐）
    ctx.font = `600 ${itemFontSize}px ${fontFamily}`;
    ctx.fillStyle = '#182230';
    ctx.textAlign = 'right';
    ctx.fillText(String(count), cellX + colWidth, cellY);
  });

  ctx.restore();

  // R7：校验 toDataURL 合法，绝不静默下载损坏的 "data:,"
  const resultUrl = canvas.toDataURL('image/png');
  if (!resultUrl.startsWith('data:image/png')) {
    throw new Error('生成含图例 PNG 失败（图像编码超出浏览器限制），请改用普通「导出 PNG 图片」重试');
  }
  return resultUrl;
}

const DEFAULT_OPTIONS = {
  backgroundColor: '#ffffff' as string | null,
  pixelRatio: 1.5,
};

type Bounds = { left: number; top: number; right: number; bottom: number };

// React Flow 的最小缩放会限制 fitView，长泳道上下端可能仍在画面外。
// 把实际内容边界转为导出克隆的坐标，留白并限制像素总量，不改编辑器缩放下限。
export function laneExportFrame(bounds: Bounds, ratio: number) {
  const { left, top, right, bottom } = bounds;
  const w = right - left, h = bottom - top;
  if (![left, top, w, h, ratio].every(Number.isFinite) || w <= 0 || h <= 0 || ratio <= 0) {
    throw new Error('未取得有效的泳道范围，请等待画布加载后重试');
  }
  const margin = 24;
  const width = w + 2 * margin, height = h + 2 * margin;
  // 默认按 1:1 画布坐标输出。超长或超宽时等比收缩，限制最长边及总像素。
  const scale = Math.min(1, 8100 / ratio / Math.max(width, height),
    Math.sqrt(24000000 / (width * height)) / ratio);
  return {
    width: Math.ceil(width * scale), height: Math.ceil(height * scale),
    style: {
      transformOrigin: '0 0',
      transform: `translate(${(margin - left) * scale}px, ${(margin - top) * scale}px) scale(${scale})`,
    },
  };
}

export type LaneExportFrame = ReturnType<typeof laneExportFrame>;

export function resolveLanePngOptions(params: {
  hasLane: boolean;
  zoom: number;
  origin: { left: number; top: number };
  screen: Bounds;
  content: Bounds;
  ratio: number;
}): Partial<LaneExportFrame> {
  const { hasLane, zoom, origin, screen, content, ratio } = params;
  if (!hasLane) return {};
  if (!Number.isFinite(zoom) || zoom <= 0) return {};
  if (
    !Number.isFinite(content.left) ||
    !Number.isFinite(content.top) ||
    !Number.isFinite(content.right) ||
    !Number.isFinite(content.bottom)
  ) {
    return {};
  }
  const overflowsScreen =
    content.left < screen.left ||
    content.right > screen.right ||
    content.top < screen.top ||
    content.bottom > screen.bottom;
  // S0 R1：minZoom 降至 0.2 后，长泳道 fitView 可能全部缩进视口但 zoom 远小于 1。
  // 只要存在泳道且（zoom < 1 或任意边界超出视口），都走 1:1 画布坐标克隆导出，防止 0.2x 模糊截屏。
  if (zoom >= 1 && !overflowsScreen) return {};
  return laneExportFrame(
    {
      left: (content.left - origin.left) / zoom,
      top: (content.top - origin.top) / zoom,
      right: (content.right - origin.left) / zoom,
      bottom: (content.bottom - origin.top) / zoom,
    },
    ratio,
  );
}

function lanePngOptions(viewport: HTMLElement, ratio: number) {
  const hasLane = Boolean(viewport.querySelector('.react-flow__node-lane'));
  if (!hasLane) return {};
  const host = viewport.closest('.react-flow');
  if (!host) return {};
  const screen = host.getBoundingClientRect();
  const origin = viewport.getBoundingClientRect();
  const zoom = new DOMMatrixReadOnly(getComputedStyle(viewport).transform).a;
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (const item of Array.from(viewport.querySelectorAll<Element>(
    '.react-flow__node, .react-flow__edge, .react-flow__edgelabel-renderer > *',
  ))) {
    const rect = item.getBoundingClientRect();
    if ((!rect.width && !rect.height) || getComputedStyle(item).visibility === 'hidden') continue;
    left = Math.min(left, rect.left);
    top = Math.min(top, rect.top);
    right = Math.max(right, rect.right);
    bottom = Math.max(bottom, rect.bottom);
  }
  return resolveLanePngOptions({
    hasLane,
    zoom,
    origin: { left: origin.left, top: origin.top },
    screen: { left: screen.left, top: screen.top, right: screen.right, bottom: screen.bottom },
    content: { left, top, right, bottom },
    ratio,
  });
}

const EXPORTING_CLEAN_CLASS = 'bf-exporting-png';

async function withCleanExportViewport<T>(el: HTMLElement, fn: () => Promise<T>): Promise<T> {
  el.classList.add(EXPORTING_CLEAN_CLASS);
  try {
    return await fn();
  } finally {
    el.classList.remove(EXPORTING_CLEAN_CLASS);
  }
}

export async function exportCanvasAsPng(
  canvasName: string,
  options: ExportImageOptions = {},
): Promise<void> {
  if (options.beforeCapture) await options.beforeCapture();
  const el = getViewportElement();
  const opts = { ...DEFAULT_OPTIONS, ...options };
  let dataUrl = await withCleanExportViewport(el, () =>
    toPng(el, {
      ...lanePngOptions(el, opts.pixelRatio),
      backgroundColor: opts.backgroundColor ?? undefined,
      pixelRatio: opts.pixelRatio,
      ...HTML_TO_IMAGE_PERF_OPTS,
    }),
  );
  const withLegend = Boolean(opts.legendCounts);
  if (opts.legendCounts) {
    dataUrl = await composeLegendOntoPng(
      dataUrl,
      opts.legendCounts,
      opts.pixelRatio,
      opts.backgroundColor,
    );
  }
  triggerDownloadFromDataUrl(dataUrl, buildExportFilename(canvasName, 'png', { withLegend }));
}

export async function exportCanvasAsJpg(
  canvasName: string,
  options: ExportImageOptions = {},
): Promise<void> {
  if (options.beforeCapture) await options.beforeCapture();
  const el = getViewportElement();
  const opts = { ...DEFAULT_OPTIONS, ...options };
  // JPG 不支持透明背景，强制 '#ffffff'（即使 caller 传 null 也覆盖）
  const dataUrl = await withCleanExportViewport(el, () =>
    toJpeg(el, {
      backgroundColor: opts.backgroundColor ?? '#ffffff',
      pixelRatio: opts.pixelRatio,
      quality: 0.95,
      ...HTML_TO_IMAGE_PERF_OPTS,
    }),
  );
  triggerDownloadFromDataUrl(dataUrl, buildExportFilename(canvasName, 'jpg'));
}

export async function exportCanvasAsSvg(
  canvasName: string,
  options: ExportImageOptions = {},
): Promise<void> {
  if (options.beforeCapture) await options.beforeCapture();
  const el = getViewportElement();
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const dataUrl = await withCleanExportViewport(el, () =>
    toSvg(el, {
      backgroundColor: opts.backgroundColor ?? undefined,
      ...HTML_TO_IMAGE_PERF_OPTS,
    }),
  );
  triggerDownloadFromDataUrl(dataUrl, buildExportFilename(canvasName, 'svg'));
}
