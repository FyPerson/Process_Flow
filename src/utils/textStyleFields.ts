// 文本框格式三字段（textFontFamily / textFontSize / textColor）的共享透传函数
//
// 背景：服务端 NodeSchema 允许任何类型的节点携带这三字段（schema 不做跨字段限制），
// 历史数据里普通节点 / 分组都可能有。三字段进合并白名单后，保存链路上任一分支
// 如果不原样透传，就会被服务端当成「字段被删除」——作者自动保存会丢数据，
// 非作者自动保存会被 forbidden_modify_others_node 拒绝。
// 因此「普通 / 分组 / 文本框（以及之后的泳道）」所有保存分支统一调用本函数。
//
// 语义（方案 §4.5 第 4 项、§4.9）：按「值 !== undefined」判断，不是真值判断：
// - textColor: ""（空字符串）是合法值，必须原样保留
// - 值为 undefined 时不写键（与落库 JSON 语义一致，也让 deepEqualStorage 不产生假差异）

import type { TextAlign, TextFontKey } from '../types/flow';

export interface TextStyleFields {
  textFontFamily?: TextFontKey;
  textFontSize?: number;
  textColor?: string;
  textBackgroundColor?: string;
  textBorderColor?: string;
  textAlign?: TextAlign;
}

/** 从 data（React Flow 节点 data 或 storage 节点）里取出文本框样式字段；未设置的字段不产生键 */
export function pickTextStyleFields(
  data: Record<string, unknown> | undefined | null,
): TextStyleFields {
  const out: TextStyleFields = {};
  if (!data) return out;
  if (data.textFontFamily !== undefined) {
    out.textFontFamily = data.textFontFamily as TextFontKey;
  }
  if (data.textFontSize !== undefined) {
    out.textFontSize = data.textFontSize as number;
  }
  if (data.textColor !== undefined) {
    out.textColor = data.textColor as string;
  }
  if (data.textBackgroundColor !== undefined) {
    out.textBackgroundColor = data.textBackgroundColor as string;
  }
  if (data.textBorderColor !== undefined) {
    out.textBorderColor = data.textBorderColor as string;
  }
  if (data.textAlign !== undefined) {
    out.textAlign = data.textAlign as TextAlign;
  }
  return out;
}
