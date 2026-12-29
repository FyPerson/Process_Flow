import { memo } from 'react';
import { Card, ColorField } from '../ui';

interface EdgeStyleEditorProps {
  // Basic properties
  edgeLabel: string;
  edgeColor: string;
  edgeWidth: number;
  edgeArrowType: 'forward' | 'reverse' | 'both' | 'none';
  edgeOffset: number;
  isCrossing?: boolean;

  onLabelChange: (label: string) => void;
  onCommitLabelChange: () => void;
  onColorChange: (color: string) => void;
  onCommitColorChange: () => void;
  onWidthChange: (width: number) => void;
  onCommitWidthChange: () => void;
  onArrowTypeChange: (type: 'forward' | 'reverse' | 'both' | 'none') => void;
  onOffsetChange: (offset: number) => void;

  // Label Style Properties
  edgeLabelFontSize: number;
  edgeLabelFontSizeStr: string;
  edgeLabelFontFamily: string;
  edgeLabelFontWeight: number;
  edgeLabelColor: string;
  edgeLabelBgColor: string;
  edgeLabelOpacity: number;
  edgeLabelOpacityStr: string;

  edgeLabelBgWidth: 'auto' | number;
  edgeLabelBgHeight: 'auto' | number;
  edgeLabelBgWidthStr: string;
  edgeLabelBgHeightStr: string;

  // Label Style Handlers
  onLabelFontSizeChange: (str: string) => void;
  onCommitLabelFontSizeChange: (str: string) => void;

  onLabelFontFamilyChange: (family: string) => void;
  onLabelFontWeightChange: (weight: number) => void;

  onLabelColorChange: (color: string) => void;
  onLabelBgColorChange: (color: string) => void;

  onLabelOpacityChange: (value: number, str: string) => void;
  onCommitLabelOpacityChange: () => void;

  onLabelBgWidthChange: (str: string) => void;
  onCommitLabelBgWidth: (str: string) => void;

  onLabelBgHeightChange: (str: string) => void;
  onCommitLabelBgHeight: (str: string) => void;

  onResetBgWidth: () => void;
  onResetBgHeight: () => void;

  // Refs for focus management
  editingInputRef: React.MutableRefObject<HTMLElement | null>;
  onInputFocus: (e: React.FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => void;
  onInputBlur: (e: React.FocusEvent<HTMLInputElement | HTMLTextAreaElement>) => void;
  handleKeyDown: (e: React.KeyboardEvent) => void;
}

export const EdgeStyleEditor = memo(function EdgeStyleEditor({
  edgeLabel,
  edgeColor,
  edgeWidth,
  edgeArrowType,
  edgeOffset,
  isCrossing = false,
  onLabelChange,
  onCommitLabelChange,
  onColorChange,
  onCommitColorChange,
  onWidthChange,
  onCommitWidthChange,
  onArrowTypeChange,
  onOffsetChange,

  edgeLabelFontSize,
  edgeLabelFontSizeStr,
  edgeLabelFontFamily,
  edgeLabelFontWeight,
  edgeLabelColor,
  edgeLabelBgColor,
  edgeLabelOpacity,
  edgeLabelOpacityStr,
  edgeLabelBgWidth,
  edgeLabelBgHeight,
  edgeLabelBgWidthStr,
  edgeLabelBgHeightStr,

  onLabelFontSizeChange,
  onCommitLabelFontSizeChange,
  onLabelFontFamilyChange,
  onLabelFontWeightChange,
  onLabelColorChange,
  onLabelBgColorChange,
  onLabelOpacityChange,
  onCommitLabelOpacityChange,
  onLabelBgWidthChange,
  onCommitLabelBgWidth,
  onLabelBgHeightChange,
  onCommitLabelBgHeight,
  onResetBgWidth,
  onResetBgHeight,

  onInputFocus,
  onInputBlur,
  handleKeyDown,
}: EdgeStyleEditorProps) {
  return (
    <div className="panel-card-stack">
      <Card title="连线基础">
        <div className="panel-form-stack">
          <div className="info-item">
            <span className="info-label">连线标签</span>
            <input
              type="text"
              className="info-input"
              value={edgeLabel}
              onChange={(e) => onLabelChange(e.target.value)}
              onBlur={onCommitLabelChange}
              onKeyDown={handleKeyDown}
              placeholder="例如：是 / 否 / 提交"
            />
          </div>

          <div className="info-item">
            <span className="info-label">箭头方向</span>
            <div className="arrow-type-selector">
              <button
                type="button"
                className={`arrow-btn ${edgeArrowType === 'forward' ? 'active' : ''}`}
                onClick={() => onArrowTypeChange('forward')}
                title="正向箭头"
              >
                →
              </button>
              <button
                type="button"
                className={`arrow-btn ${edgeArrowType === 'reverse' ? 'active' : ''}`}
                onClick={() => onArrowTypeChange('reverse')}
                title="反向箭头"
              >
                ←
              </button>
              <button
                type="button"
                className={`arrow-btn ${edgeArrowType === 'both' ? 'active' : ''}`}
                onClick={() => onArrowTypeChange('both')}
                title="双向箭头"
              >
                ↔
              </button>
              <button
                type="button"
                className={`arrow-btn ${edgeArrowType === 'none' ? 'active' : ''}`}
                onClick={() => onArrowTypeChange('none')}
                title="无箭头"
              >
                —
              </button>
            </div>
          </div>

          <div className="info-item">
            <span className="info-label">线条颜色</span>
            <ColorField
              value={edgeColor}
              onChange={(color) => {
                onColorChange(color);
                onCommitColorChange();
              }}
            />
          </div>

          <div className="info-item">
            <span className="info-label">线条粗细 (px)</span>
            <input
              type="number"
              className="info-input"
              value={edgeWidth}
              onChange={(e) => onWidthChange(Number(e.target.value))}
              onBlur={onCommitWidthChange}
              onKeyDown={handleKeyDown}
              min={1}
              max={10}
            />
          </div>

          <div className="info-item">
            <span className="info-label">走线偏移 (px)</span>
            <div className="edge-offset-controls">
              <button type="button" className="text-size-btn" onClick={() => onOffsetChange(edgeOffset - 20)} title="减少 20px">-20</button>
              <button type="button" className="text-size-btn" onClick={() => onOffsetChange(edgeOffset - 5)} title="减少 5px">-5</button>
              <input
                type="number"
                className="info-input edge-offset-input"
                aria-label="走线偏移量"
                value={edgeOffset}
                onChange={(e) => {
                  const v = Number(e.target.value);
                  if (Number.isFinite(v)) onOffsetChange(v);
                }}
                onKeyDown={handleKeyDown}
                min={-500}
                max={500}
              />
              <button type="button" className="text-size-btn" onClick={() => onOffsetChange(edgeOffset + 5)} title="增加 5px">+5</button>
              <button type="button" className="text-size-btn" onClick={() => onOffsetChange(edgeOffset + 20)} title="增加 20px">+20</button>
              <button type="button" className="text-size-btn" onClick={() => onOffsetChange(0)} title="重置为 0">重置</button>
            </div>
            {isCrossing && (
              <small className="edge-crossing-hint" role="status">
                当前连线存在交叉，可微调偏移或在画布中直接拖动连线避让。
              </small>
            )}
          </div>
        </div>
      </Card>

      <Card title="标签样式">
        <div className="panel-form-stack">
          <div className="panel-form-grid-2">
            <div className="info-item">
              <span className="info-label">文字大小 (px)</span>
              <input
                type="number"
                className="info-input"
                value={edgeLabelFontSizeStr}
                onChange={(e) => onLabelFontSizeChange(e.target.value)}
                onFocus={(e) => {
                  onInputFocus(e);
                  onLabelFontSizeChange(String(edgeLabelFontSize));
                }}
                onBlur={(e) => {
                  onInputBlur(e);
                  onCommitLabelFontSizeChange(e.target.value);
                }}
                onKeyDown={handleKeyDown}
                min={6}
                max={72}
              />
            </div>

            <div className="info-item">
              <span className="info-label">字体粗细</span>
              <select
                className="info-input"
                value={edgeLabelFontWeight}
                onChange={(e) => onLabelFontWeightChange(Number(e.target.value))}
              >
                <option value="300">细体 (300)</option>
                <option value="400">正常 (400)</option>
                <option value="600">半粗 (600)</option>
              </select>
            </div>
          </div>

          <div className="info-item">
            <span className="info-label">字体</span>
            <select
              className="info-input"
              value={edgeLabelFontFamily}
              onChange={(e) => onLabelFontFamilyChange(e.target.value)}
            >
              <option value="微软雅黑">微软雅黑</option>
              <option value="Arial">Arial</option>
              <option value="Helvetica">Helvetica</option>
              <option value="Times New Roman">Times New Roman</option>
              <option value="Courier New">Courier New</option>
              <option value="Verdana">Verdana</option>
              <option value="Georgia">Georgia</option>
              <option value="Palatino">Palatino</option>
              <option value="Garamond">Garamond</option>
              <option value="Bookman">Bookman</option>
              <option value="Comic Sans MS">Comic Sans MS</option>
              <option value="Trebuchet MS">Trebuchet MS</option>
              <option value="Arial Black">Arial Black</option>
              <option value="Impact">Impact</option>
            </select>
          </div>

          <div className="info-item">
            <span className="info-label">文字颜色</span>
            <ColorField value={edgeLabelColor} onChange={onLabelColorChange} />
          </div>

          <div className="info-item">
            <span className="info-label">背景色</span>
            <ColorField value={edgeLabelBgColor} onChange={onLabelBgColorChange} />
          </div>

          <div className="info-item">
            <span className="info-label">背景透明度</span>
            <div className="edge-opacity-row">
              <input
                type="range"
                min="0"
                max="100"
                value={edgeLabelOpacity}
                onChange={(e) => {
                  const val = Number(e.target.value);
                  onLabelOpacityChange(val, String(val));
                  onCommitLabelOpacityChange();
                }}
              />
              <input
                type="number"
                className="edge-opacity-num"
                min="0"
                max="100"
                value={edgeLabelOpacityStr}
                onChange={(e) => {
                  onLabelOpacityChange(Number(e.target.value), e.target.value);
                }}
                onFocus={(e) => {
                  onInputFocus(e);
                  onLabelOpacityChange(edgeLabelOpacity, String(edgeLabelOpacity));
                }}
                onBlur={(e) => {
                  onInputBlur(e);
                  onCommitLabelOpacityChange();
                }}
                onKeyDown={handleKeyDown}
              />
              <span className="edge-unit">%</span>
            </div>
          </div>

          <div className="panel-form-grid-2">
            <div className="info-item">
              <div className="info-label">
                <span>背景宽 (px)</span>
                {edgeLabelBgWidth !== 'auto' && (
                  <button type="button" className="panel-mini-btn" onClick={onResetBgWidth}>
                    重置
                  </button>
                )}
              </div>
              <div className="panel-input-with-tag">
                <input
                  type="number"
                  className="info-input"
                  min="1"
                  value={edgeLabelBgWidthStr}
                  onChange={(e) => onLabelBgWidthChange(e.target.value)}
                  onFocus={onInputFocus}
                  onBlur={(e) => {
                    onInputBlur(e);
                    onCommitLabelBgWidth(e.target.value);
                  }}
                  onKeyDown={handleKeyDown}
                />
                {edgeLabelBgWidth === 'auto' && <span className="panel-input-auto-tag">自动</span>}
              </div>
            </div>

            <div className="info-item">
              <div className="info-label">
                <span>背景高 (px)</span>
                {edgeLabelBgHeight !== 'auto' && (
                  <button type="button" className="panel-mini-btn" onClick={onResetBgHeight}>
                    重置
                  </button>
                )}
              </div>
              <div className="panel-input-with-tag">
                <input
                  type="number"
                  className="info-input"
                  min="1"
                  value={edgeLabelBgHeightStr}
                  onChange={(e) => onLabelBgHeightChange(e.target.value)}
                  onFocus={onInputFocus}
                  onBlur={(e) => {
                    onInputBlur(e);
                    onCommitLabelBgHeight(e.target.value);
                  }}
                  onKeyDown={handleKeyDown}
                />
                {edgeLabelBgHeight === 'auto' && <span className="panel-input-auto-tag">自动</span>}
              </div>
            </div>
          </div>
        </div>
      </Card>
    </div>
  );
});
