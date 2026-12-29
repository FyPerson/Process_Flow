import { memo, useCallback } from 'react';
import type { FlowNodeData, NodeUpdateParams, TextAlign, TextFontKey } from '../../types/flow';
import { estimateNodeHeight } from '../../utils/nodeAutoSize';
import { Card } from '../ui';
import type { SelectedElement } from './index';

interface TextNodePropertiesPanelProps {
  selectedElement: Extract<SelectedElement, { type: 'node' }>;
  onNodeChange: (id: string, updates: NodeUpdateParams) => void;
  canEdit: boolean;
}

// 与 src/components/TextNode/index.tsx FONT_FAMILY_MAP 对齐
const FONT_OPTIONS: Array<{ value: TextFontKey; label: string }> = [
  { value: 'heiti', label: '黑体' },
  { value: 'yahei', label: '微软雅黑' },
  { value: 'kaiti', label: '楷体' },
  { value: 'songti', label: '宋体' },
  { value: 'fangsong', label: '仿宋' },
];

const FONT_SIZE_OPTIONS = [14, 18, 24, 32, 48];

const ALIGN_OPTIONS: Array<{ value: TextAlign; label: string }> = [
  { value: 'left', label: '左对齐' },
  { value: 'center', label: '居中' },
  { value: 'right', label: '右对齐' },
];

const COLOR_OPTIONS = [
  '#000000',
  '#374151',
  '#dc2626',
  '#ea580c',
  '#d97706',
  '#16a34a',
  '#2563eb',
  '#6366f1',
  '#9333ea',
  '#db2777',
];

const BG_COLOR_OPTIONS: Array<{ value: string; label: string }> = [
  { value: '#f8fafc', label: '浅灰' },
  { value: '#f0fdfa', label: '浅青' },
  { value: '#eff6ff', label: '浅蓝' },
  { value: '#fffbeb', label: '浅黄' },
  { value: '#fef2f2', label: '浅红' },
  { value: '#f5f3ff', label: '浅紫' },
];

const BORDER_COLOR_OPTIONS: Array<{ value: string; label: string }> = [
  { value: '#cbd5e1', label: '浅灰边框' },
  { value: '#5eead4', label: '青色边框' },
  { value: '#93c5fd', label: '蓝色边框' },
  { value: '#fcd34d', label: '琥珀边框' },
  { value: '#fca5a5', label: '浅红边框' },
  { value: '#c4b5fd', label: '浅紫边框' },
];

function safeHexForColorInput(value: string | undefined, fallback: string): string {
  return value && /^#[0-9a-fA-F]{6}$/.test(value) ? value : fallback;
}

export const TextNodePropertiesPanel = memo(
  ({ selectedElement, onNodeChange, canEdit }: TextNodePropertiesPanelProps) => {
    const data = selectedElement.data as FlowNodeData;

    const update = useCallback(
      (patch: Partial<FlowNodeData>) => {
        onNodeChange(data.id, { data: patch });
      },
      [data.id, onNodeChange],
    );

    const fontFamily = data.textFontFamily ?? 'heiti';
    const fontSize = data.textFontSize ?? 24;
    const color = data.textColor ?? '#000000';
    const textAlign = data.textAlign ?? 'left';
    const bgColor = data.textBackgroundColor;
    const borderColor = data.textBorderColor;

    return (
      <fieldset disabled={!canEdit} className="panel-fieldset">
        <Card title="文字内容">
          <textarea
            className="info-textarea"
            value={data.name}
            onChange={(e) => update({ name: e.target.value })}
            rows={3}
            placeholder="请输入说明文字"
          />
        </Card>

        <Card title="字体与排版">
          <div className="panel-form-stack">
            <div className="info-item">
              <span className="info-label">字体</span>
              <select
                className="info-input"
                value={fontFamily}
                onChange={(e) => update({ textFontFamily: e.target.value as TextFontKey })}
              >
                {FONT_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="info-item">
              <span className="info-label">字号</span>
              <div className="text-size-group">
                {FONT_SIZE_OPTIONS.map((size) => (
                  <button
                    key={size}
                    type="button"
                    className={`text-size-btn ${fontSize === size ? 'active' : ''}`}
                    onClick={() => update({ textFontSize: size })}
                  >
                    {size}px
                  </button>
                ))}
              </div>
            </div>

            <div className="info-item">
              <span className="info-label">对齐方式</span>
              <div className="text-align-group" role="group" aria-label="文字对齐方式">
                {ALIGN_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className={`text-size-btn ${textAlign === opt.value ? 'active' : ''}`}
                    aria-pressed={textAlign === opt.value}
                    onClick={() => update({ textAlign: opt.value })}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="info-item">
              <button
                type="button"
                className="auto-height-btn"
                onClick={() => {
                  const rawW = selectedElement.node?.measured?.width
                    ?? selectedElement.node?.width
                    ?? (typeof selectedElement.node?.style?.width === 'number' ? selectedElement.node.style.width : 240);
                  const recommended = estimateNodeHeight({
                    text: data.name || '',
                    width: Number(rawW) || 240,
                    fontSize,
                    nodeType: 'text',
                  });
                  onNodeChange(data.id, {
                    style: { ...(selectedElement.node?.style || {}), height: recommended },
                  });
                }}
                title="按当前文本框宽度、字号与行数自动计算高度"
              >
                ↕ 自适应内容高度
              </button>
            </div>
          </div>
        </Card>

        <Card title="文字颜色">
          <div className="text-color-swatches">
            {COLOR_OPTIONS.map((c) => (
              <button
                key={c}
                type="button"
                className={`text-color-swatch ${color === c ? 'active' : ''}`}
                onClick={() => update({ textColor: c })}
                title={c}
                aria-label={`文字颜色 ${c}`}
                style={{ background: c }}
              />
            ))}
            <input
              type="color"
              value={safeHexForColorInput(color, '#000000')}
              onChange={(e) => update({ textColor: e.target.value })}
              title="自定义文字颜色"
            />
          </div>
        </Card>

        <Card title="背景与边框">
          <div className="panel-form-stack">
            <div className="info-item">
              <span className="info-label">浅底背景</span>
              <div className="text-color-swatches">
                <button
                  type="button"
                  className={`text-color-swatch text-color-swatch--none ${!bgColor ? 'active' : ''}`}
                  onClick={() => update({ textBackgroundColor: undefined })}
                  title="透明无背景"
                  aria-label="背景透明"
                  aria-pressed={!bgColor}
                />
                {BG_COLOR_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className={`text-color-swatch ${bgColor === opt.value ? 'active' : ''}`}
                    onClick={() => update({ textBackgroundColor: opt.value })}
                    title={`${opt.label} (${opt.value})`}
                    aria-label={`背景色 ${opt.label}`}
                    aria-pressed={bgColor === opt.value}
                    style={{ background: opt.value }}
                  />
                ))}
                <input
                  type="color"
                  value={safeHexForColorInput(bgColor, '#f8fafc')}
                  onChange={(e) => update({ textBackgroundColor: e.target.value })}
                  title="自定义背景颜色"
                />
              </div>
            </div>

            <div className="info-item">
              <span className="info-label">细边框</span>
              <div className="text-color-swatches">
                <button
                  type="button"
                  className={`text-color-swatch text-color-swatch--none ${!borderColor ? 'active' : ''}`}
                  onClick={() => update({ textBorderColor: undefined })}
                  title="无边框"
                  aria-label="无边框"
                  aria-pressed={!borderColor}
                />
                {BORDER_COLOR_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className={`text-color-swatch ${borderColor === opt.value ? 'active' : ''}`}
                    onClick={() => update({ textBorderColor: opt.value })}
                    title={`${opt.label} (${opt.value})`}
                    aria-label={opt.label}
                    aria-pressed={borderColor === opt.value}
                    style={{ background: '#ffffff', boxShadow: `inset 0 0 0 3px ${opt.value}` }}
                  />
                ))}
                <input
                  type="color"
                  value={safeHexForColorInput(borderColor, '#cbd5e1')}
                  onChange={(e) => update({ textBorderColor: e.target.value })}
                  title="自定义边框颜色"
                />
              </div>
            </div>
          </div>
        </Card>
      </fieldset>
    );
  },
);

TextNodePropertiesPanel.displayName = 'TextNodePropertiesPanel';
