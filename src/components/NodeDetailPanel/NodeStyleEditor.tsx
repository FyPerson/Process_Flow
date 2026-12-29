import { memo } from 'react';
import { Card, ColorField } from '../ui';

interface NodeStyleEditorProps {
  // Node Identity
  nodeType?: string;
  nodeSubType?: string;

  // Dimensions
  width: number | undefined;
  height: number | undefined;
  widthStr: string;
  heightStr: string;
  onWidthChange: (val: number | undefined, str: string) => void;
  onHeightChange: (val: number | undefined, str: string) => void;
  onCommitDimension: () => void;
  onAutoHeight?: () => void;

  // Font
  fontSize: number;
  fontSizeStr: string;
  fontColor: string;
  fontFamily: string;
  fontWeight: number;
  onFontSizeChange: (val: number, str: string) => void;
  onCommitFontSize: () => void;
  onFontColorChange: (val: string) => void;
  onFontFamilyChange: (val: string) => void;
  onFontWeightChange: (val: number) => void;

  // Background & Border
  backgroundColor: string;
  borderColor: string;
  borderWidth: number;
  onBackgroundColorChange: (val: string) => void;
  onBorderColorChange: (val: string) => void;
  onBorderWidthChange: (val: number) => void;

  // Refs
  editingInputRef: React.MutableRefObject<HTMLElement | null>;
  onInputFocus: (e: React.FocusEvent<HTMLElement>) => void;
  onInputBlur: (e: React.FocusEvent<HTMLElement>) => void;
  handleKeyDown: (e: React.KeyboardEvent) => void;
}

export const NodeStyleEditor = memo(function NodeStyleEditor({
  width,
  height,
  widthStr,
  heightStr,
  onWidthChange,
  onHeightChange,
  onCommitDimension,
  onAutoHeight,

  fontSize,
  fontSizeStr,
  fontColor,
  fontFamily,
  fontWeight,
  onFontSizeChange,
  onCommitFontSize,
  onFontColorChange,
  onFontFamilyChange,
  onFontWeightChange,

  backgroundColor,
  borderColor,
  borderWidth,
  onBackgroundColorChange,
  onBorderColorChange,
  onBorderWidthChange,

  onInputFocus,
  onInputBlur,
  handleKeyDown,
}: NodeStyleEditorProps) {
  return (
    <div className="panel-card-stack">
      <Card title="尺寸">
        <div className="panel-form-grid-2">
          <div className="info-item">
            <span className="info-label">宽度 (px)</span>
            <div className="panel-input-with-tag">
              <input
                type="number"
                className="info-input"
                value={widthStr}
                onChange={(e) => {
                  const str = e.target.value;
                  const num = str === '' ? undefined : Number(str);
                  onWidthChange(num, str);
                }}
                onFocus={onInputFocus}
                onBlur={(e) => {
                  onInputBlur(e);
                  onCommitDimension();
                }}
                onKeyDown={handleKeyDown}
                placeholder="自动"
              />
              {width === undefined && <span className="panel-input-auto-tag">自动</span>}
            </div>
          </div>

          <div className="info-item">
            <span className="info-label">高度 (px)</span>
            <div className="panel-input-with-tag">
              <input
                type="number"
                className="info-input"
                value={heightStr}
                onChange={(e) => {
                  const str = e.target.value;
                  const num = str === '' ? undefined : Number(str);
                  onHeightChange(num, str);
                }}
                onFocus={onInputFocus}
                onBlur={(e) => {
                  onInputBlur(e);
                  onCommitDimension();
                }}
                onKeyDown={handleKeyDown}
                placeholder="自动"
              />
              {height === undefined && <span className="panel-input-auto-tag">自动</span>}
            </div>
          </div>
        </div>
        {onAutoHeight && (
          <div className="auto-height-row">
            <button
              type="button"
              className="auto-height-btn"
              onClick={onAutoHeight}
              title="按当前宽度、字号和文本行数自动调整高度，防止多行文本裁切"
            >
              ↕ 自适应内容高度
            </button>
          </div>
        )}
      </Card>

      <Card title="文字">
        <div className="panel-form-stack">
          <div className="info-item">
            <span className="info-label">字体</span>
            <select
              className="info-input"
              value={fontFamily}
              onChange={(e) => onFontFamilyChange(e.target.value)}
            >
              <option value="微软雅黑">微软雅黑</option>
              <option value="SimSun">宋体</option>
              <option value="SimHei">黑体</option>
              <option value="Arial">Arial</option>
              <option value="Times New Roman">Times New Roman</option>
            </select>
          </div>

          <div className="panel-form-grid-2">
            <div className="info-item">
              <span className="info-label">字号 (px)</span>
              <input
                type="number"
                className="info-input"
                value={fontSizeStr}
                onChange={(e) => {
                  const str = e.target.value;
                  const num = Number(str);
                  onFontSizeChange(isNaN(num) ? 14 : num, str);
                }}
                onFocus={(e) => {
                  onInputFocus(e);
                  onFontSizeChange(fontSize, String(fontSize));
                }}
                onBlur={(e) => {
                  onInputBlur(e);
                  onCommitFontSize();
                }}
                onKeyDown={handleKeyDown}
                placeholder="14"
              />
            </div>

            <div className="info-item">
              <span className="info-label">字重</span>
              <select
                className="info-input"
                value={fontWeight}
                onChange={(e) => onFontWeightChange(Number(e.target.value))}
              >
                <option value={300}>细体 (300)</option>
                <option value={400}>正常 (400)</option>
                <option value={600}>粗体 (600)</option>
              </select>
            </div>
          </div>

          <div className="info-item">
            <span className="info-label">字体颜色</span>
            <ColorField value={fontColor} onChange={onFontColorChange} />
          </div>
        </div>
      </Card>

      <Card title="背景与边框">
        <div className="panel-form-stack">
          <div className="info-item">
            <span className="info-label">背景颜色</span>
            <ColorField value={backgroundColor} onChange={onBackgroundColorChange} />
          </div>

          <div className="info-item">
            <span className="info-label">边框颜色</span>
            <ColorField value={borderColor} onChange={onBorderColorChange} />
          </div>

          <div className="info-item">
            <span className="info-label">边框宽 (px)</span>
            <input
              type="number"
              className="info-input"
              value={borderWidth}
              onChange={(e) => onBorderWidthChange(Number(e.target.value))}
              min={0}
              max={10}
            />
          </div>
        </div>
      </Card>
    </div>
  );
});
