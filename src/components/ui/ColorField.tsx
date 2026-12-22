import { HexColorInput } from '../NodeDetailPanel/HexColorInput';
import './ui.css';

export interface ColorFieldProps {
  value: string;
  onChange: (color: string) => void;
  presets?: readonly string[];
  disabled?: boolean;
  fontSize?: string;
  className?: string;
}

/** 通用颜色字段：包裹现有 HexColorInput，可选附带快捷色板 */
export function ColorField({
  value,
  onChange,
  presets,
  disabled = false,
  fontSize = '13px',
  className,
}: ColorFieldProps) {
  const normalized = value.toLowerCase();
  return (
    <div className={['ui-color-field', disabled ? 'disabled' : '', className || ''].filter(Boolean).join(' ')}>
      <HexColorInput value={value} onChange={onChange} fontSize={fontSize} />
      {presets && presets.length > 0 && (
        <div className="ui-color-presets">
          {presets.map((hex) => (
            <button
              key={hex}
              type="button"
              className={`ui-color-swatch${hex.toLowerCase() === normalized ? ' active' : ''}`}
              style={{ backgroundColor: hex }}
              title={hex}
              aria-label={`选择颜色 ${hex}`}
              disabled={disabled}
              onClick={() => onChange(hex)}
            />
          ))}
        </div>
      )}
    </div>
  );
}
