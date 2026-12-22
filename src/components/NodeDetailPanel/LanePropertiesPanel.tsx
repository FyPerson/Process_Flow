import type { Node } from '@xyflow/react';
import type { FlowNodeData, NodeUpdateParams } from '../../types/flow';
import { Card } from '../ui';
import { COLOR_PRESETS } from './nodeColorPresets';
import './LanePropertiesPanel.css';

interface Props {
  node: Node<FlowNodeData>;
  canEdit: boolean;
  onNodeChange: (id: string, updates: NodeUpdateParams) => void;
}

const DEFAULT_BACKGROUND = '#f8fafc';

export function LanePropertiesPanel({ node, canEdit, onNodeChange }: Props) {
  const name = node.data.name;
  const background = node.style?.background ?? DEFAULT_BACKGROUND;
  const setBackground = (value: string) => {
    if (canEdit && value !== background) {
      onNodeChange(node.id, { style: { background: value } });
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
          {COLOR_PRESETS.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              style={{ backgroundColor: value }}
              title={label}
              aria-label={label}
              aria-pressed={value === background}
              onClick={() => setBackground(value)}
            />
          ))}
        </div>
      </Card>
    </fieldset>
  );
}
