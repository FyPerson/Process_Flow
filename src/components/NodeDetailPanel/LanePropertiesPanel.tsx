import type { Node } from '@xyflow/react';
import type { FlowNodeData, NodeUpdateParams } from '../../types/flow';
import { Card } from '../ui';
import { LANE_COLOR_PRESETS } from '../../utils/lanes';
import './LanePropertiesPanel.css';

interface Props {
  node: Node<FlowNodeData>;
  canEdit: boolean;
  onNodeChange: (id: string, updates: NodeUpdateParams) => void;
}

const DEFAULT_BACKGROUND = '#f8fafc';
const HEX6_RE = /^#[0-9a-fA-F]{6}$/;

function toPickerHex(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_BACKGROUND;
  const trimmed = raw.trim();
  if (HEX6_RE.test(trimmed)) return trimmed.toLowerCase();
  if (/^#[0-9a-fA-F]{3}$/.test(trimmed)) {
    const [, r, g, b] = trimmed;
    return `#${r}${r}${g}${g}${b}${b}`.toLowerCase();
  }
  return DEFAULT_BACKGROUND;
}

export function LanePropertiesPanel({ node, canEdit, onNodeChange }: Props) {
  const name = node.data.name;
  const background = typeof node.style?.background === 'string' ? node.style.background : DEFAULT_BACKGROUND;
  const normalizedBg = background.trim().toLowerCase();
  const pickerHex = toPickerHex(background);
  const setBackground = (value: string) => {
    const next = value.trim().toLowerCase();
    if (canEdit && next !== normalizedBg) {
      onNodeChange(node.id, { style: { background: next } });
    }
  };

  return (
    <fieldset className="lane-properties" disabled={!canEdit}>
      <Card title="泳道信息">
        <label className="info-item">
          <span className="info-label">泳道名称</span>
          <input
            key={`${node.id}:${name}`}
            type="text"
            className="info-input"
            placeholder="泳道名称"
            defaultValue={name}
            maxLength={200}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229) return;
              if (event.key === 'Escape') event.currentTarget.value = name;
              if (event.key === 'Escape' || event.key === 'Enter') {
                event.preventDefault();
                event.currentTarget.blur();
              }
            }}
            onBlur={(event) => {
              const value = event.currentTarget.value;
              const next = value.trim();
              if (!canEdit || !next || next === name || value === name) {
                event.currentTarget.value = name;
                return;
              }
              onNodeChange(node.id, { data: { name: next } });
            }}
          />
        </label>
      </Card>

      <Card
        title="泳道底色"
        extra={
          <button
            type="button"
            className="lane-color-reset"
            disabled={background === DEFAULT_BACKGROUND}
            onClick={() => setBackground(DEFAULT_BACKGROUND)}
          >
            恢复默认
          </button>
        }
      >
        <div className="lane-colors" role="group" aria-label="泳道底色">
          {LANE_COLOR_PRESETS.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              style={{ backgroundColor: value }}
              title={`${label} (${value})`}
              aria-label={label}
              aria-pressed={value === normalizedBg}
              onClick={() => setBackground(value)}
            />
          ))}
        </div>
        <label className="lane-custom-color-row">
          <span className="lane-custom-color-label">自定义底色</span>
          <span className="lane-custom-color-control">
            <input
              type="color"
              className="lane-custom-color-input"
              aria-label="自定义泳道底色"
              data-testid="lane-custom-color-input"
              value={pickerHex}
              onChange={(event) => setBackground(event.target.value)}
            />
            <code className="lane-custom-color-hex">{normalizedBg}</code>
          </span>
        </label>
      </Card>
    </fieldset>
  );
}
