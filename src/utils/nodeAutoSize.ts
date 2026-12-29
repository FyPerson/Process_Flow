import type { NodeType } from '../types/flow';

export interface EstimateNodeHeightParams {
  text: string;
  width: number;
  fontSize?: number;
  nodeType?: NodeType | string;
}

const MIN_NODE_HEIGHT = 40;
const MAX_NODE_HEIGHT = 1200;

function estimateLineVisualUnits(line: string): number {
  let units = 0;
  for (const ch of line) {
    // CJK 与全角字符按 1.0em 算，ASCII/窄字符按 0.56em 算
    units += /[\u2e80-\u9fff\uf900-\ufaff\ufe30-\ufe4f\uff00-\uffef]/.test(ch) ? 1.0 : 0.56;
  }
  return Math.max(units, 1);
}

/**
 * 按节点当前宽度、字号与文本内容估算舒适高度，防止多行文本贴底裁切。
 * 结果始终钳位在 [40, 1200] 整数 px。
 */
export function estimateNodeHeight({
  text,
  width,
  fontSize = 14,
  nodeType = 'process',
}: EstimateNodeHeightParams): number {
  const safeFont = Number.isFinite(fontSize) && fontSize > 0 ? fontSize : 14;
  const safeWidth = Number.isFinite(width) && width > 40 ? width : 180;

  let usableWidth = safeWidth - 28;
  let paddingY = 24;
  let minH = 48;

  if (nodeType === 'decision') {
    usableWidth = Math.max(48, safeWidth * 0.58);
    paddingY = 36;
    minH = 68;
  } else if (nodeType === 'terminator') {
    usableWidth = Math.max(60, safeWidth - 36);
    paddingY = 24;
    minH = 44;
  } else if (nodeType === 'text') {
    usableWidth = Math.max(40, safeWidth - 20);
    paddingY = 18;
    minH = 36;
  } else if (nodeType === 'data') {
    usableWidth = Math.max(56, safeWidth - 40);
    paddingY = 24;
    minH = 52;
  }

  const rawLines = (text || '').split(/\r?\n/);
  const unitsPerLine = Math.max(1, usableWidth / safeFont);

  let totalLines = 0;
  for (const line of rawLines) {
    if (line.trim().length === 0) {
      totalLines += 1;
    } else {
      totalLines += Math.max(1, Math.ceil(estimateLineVisualUnits(line) / unitsPerLine));
    }
  }
  totalLines = Math.max(1, totalLines);

  const lineHeight = safeFont * 1.45;
  const estimated = Math.ceil(totalLines * lineHeight + paddingY);
  return Math.min(MAX_NODE_HEIGHT, Math.max(MIN_NODE_HEIGHT, Math.max(minH, estimated)));
}
