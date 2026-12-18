// 文本框调整尺寸：把新的宽高写回 style.width / style.height（纯函数，可单测）
//
// 背景（S0 修复批 H1）：文本框刷新后原先走 CustomNode（有 onResize / onResizeEnd 写 style），
// S0 把加载映射改为运行时 type 'text' 后，TextNode 的 NodeResizer 没有这两个回调，
// React Flow 的 dimensions change 只更新 measured、不写 style；而保存链路（convertNodesToStorage
// 的 text 分支）读的是 style.width/height，结果改了尺寸刷新后回到旧尺寸。
//
// 语义：
//  - canEdit === false → 原样返回（同一个数组引用，调用方可据此判断没有变化）
//  - 目标节点不存在 / 宽高不是有限正数 → 原样返回
//  - 其余字段（position / data / parentId …）与 style 里的其他键保持不变

import type { Node } from '@xyflow/react';

export function applyTextResize<T extends Node>(
  nodes: T[],
  id: string,
  width: number,
  height: number,
  canEdit: boolean,
): T[] {
  if (!canEdit) return nodes;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return nodes;
  }
  if (!nodes.some((n) => n.id === id)) return nodes;
  return nodes.map((n) =>
    n.id === id ? { ...n, style: { ...n.style, width, height } } : n,
  );
}
