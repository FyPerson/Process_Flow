import { memo, useCallback } from 'react';
import type { FlowNodeData, NodeUpdateParams, TextFontKey } from '../../types/flow';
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

        <Card title="字体与字号">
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
              value={color}
              onChange={(e) => update({ textColor: e.target.value })}
              title="自定义颜色"
            />
          </div>
        </Card>
      </fieldset>
    );
  },
);

TextNodePropertiesPanel.displayName = 'TextNodePropertiesPanel';
