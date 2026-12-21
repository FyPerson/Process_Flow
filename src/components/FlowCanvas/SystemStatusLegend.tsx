import { Panel, type Node } from '@xyflow/react';
import type { FlowNodeData } from '../../types/flow';
import { countSystemStatus, SYSTEM_STATUS_COLORS, SYSTEM_STATUS_OPTIONS } from '../../utils/systemStatus';

interface Props {
  nodes: Node<FlowNodeData>[];
  panelVisible: boolean;
}

// 当前页的受控 nodes 来自 FlowCanvas。Panel 不在导出图片使用的 viewport 内。
export function SystemStatusLegend({ nodes, panelVisible }: Props) {
  const counts = countSystemStatus(nodes);
  if (!counts) return null;

  return (
    <Panel
      position="bottom-right"
      className={`system-status-legend${panelVisible ? ' with-detail-panel' : ''}`}
      aria-label="系统现状统计"
    >
      <strong>系统现状</strong>
      {SYSTEM_STATUS_OPTIONS.map(({ value, label }) => (
        <span key={label} data-status={value ?? 'unmarked'}>
          <i aria-hidden="true" style={value && SYSTEM_STATUS_COLORS[value]} />
          {label}
          <b>{counts[value ?? 'unmarked']}</b>
        </span>
      ))}
    </Panel>
  );
}
