// 画布导出图片工具：基于 html-to-image
//   - exportCanvasAsPng / Jpg / Svg —— 把当前 React Flow 视图截屏为图片下载
//
// 关键约束：
//   1. 截屏目标是 .react-flow__viewport（含所有节点/连线），不是 .react-flow（会带上 Controls/MiniMap/工具栏）
//   2. 调用前 caller 应先 fitView()，否则只截到当前 viewport 可见部分；本工具不直接调 fitView（避免依赖 react-flow 实例）
//   3. 文件名格式：${canvasName}-${YYYYMMDD-HHmm}.{ext}，canvasName 经 safeName 过滤
//   4. 背景色默认 '#ffffff'，避免透明背景在 PNG/JPG 上看起来异常

import { toPng, toJpeg, toSvg } from 'html-to-image';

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
export function buildExportFilename(canvasName: string, ext: 'png' | 'jpg' | 'svg'): string {
  return `${safeFilename(canvasName)}-${formatExportTimestamp()}.${ext}`;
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

export async function exportCanvasAsPng(
  canvasName: string,
  options: ExportImageOptions = {},
): Promise<void> {
  if (options.beforeCapture) await options.beforeCapture();
  const el = getViewportElement();
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const dataUrl = await toPng(el, {
    ...lanePngOptions(el, opts.pixelRatio),
    backgroundColor: opts.backgroundColor ?? undefined,
    pixelRatio: opts.pixelRatio,
    ...HTML_TO_IMAGE_PERF_OPTS,
  });
  triggerDownloadFromDataUrl(dataUrl, buildExportFilename(canvasName, 'png'));
}

export async function exportCanvasAsJpg(
  canvasName: string,
  options: ExportImageOptions = {},
): Promise<void> {
  if (options.beforeCapture) await options.beforeCapture();
  const el = getViewportElement();
  const opts = { ...DEFAULT_OPTIONS, ...options };
  // JPG 不支持透明背景，强制 '#ffffff'（即使 caller 传 null 也覆盖）
  const dataUrl = await toJpeg(el, {
    backgroundColor: opts.backgroundColor ?? '#ffffff',
    pixelRatio: opts.pixelRatio,
    quality: 0.95,
    ...HTML_TO_IMAGE_PERF_OPTS,
  });
  triggerDownloadFromDataUrl(dataUrl, buildExportFilename(canvasName, 'jpg'));
}

export async function exportCanvasAsSvg(
  canvasName: string,
  options: ExportImageOptions = {},
): Promise<void> {
  if (options.beforeCapture) await options.beforeCapture();
  const el = getViewportElement();
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const dataUrl = await toSvg(el, {
    backgroundColor: opts.backgroundColor ?? undefined,
    ...HTML_TO_IMAGE_PERF_OPTS,
  });
  triggerDownloadFromDataUrl(dataUrl, buildExportFilename(canvasName, 'svg'));
}
