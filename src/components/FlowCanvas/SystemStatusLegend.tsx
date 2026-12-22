import { Panel, type Node } from '@xyflow/react';
import type { FlowNodeData } from '../../types/flow';
import { countSystemStatus, SYSTEM_STATUS_COLORS, SYSTEM_STATUS_OPTIONS } from '../../utils/systemStatus';

interface Props {
  nodes: Node<FlowNodeData>[];
  panelVisible: boolean;
  /** S0 R4：嵌入右下唯一堆叠容器时为 true（只渲染卡片内容，不包裹独立 <Panel> 也不单独施加避让） */
  embedded?: boolean;
}

// 当前页的受控 nodes 来自 FlowCanvas。Panel 不在导出图片使用的 viewport 内。
export function SystemStatusLegend({ nodes, panelVisible, embedded = false }: Props) {
  const counts = countSystemStatus(nodes);
  if (!counts) return null;

  const content = (
    <>
      <strong>系统现状</strong>
      {SYSTEM_STATUS_OPTIONS.map(({ value, label }) => (
        <span key={label} data-status={value ?? 'unmarked'}>
          <i aria-hidden="true" style={value && SYSTEM_STATUS_COLORS[value]} />
          {label}
          <b>{counts[value ?? 'unmarked']}</b>
        </span>
      ))}
    </>
  );

  if (embedded) {
    return (
      <div
        className="system-status-legend system-status-legend--embedded"
        role="region"
        aria-label="系统现状统计"
      >
        {content}
      </div>
    );
  }

  return (
    <Panel
      position="bottom-right"
      className={`system-status-legend${panelVisible ? ' with-detail-panel' : ''}`}
      aria-label="系统现状统计"
    >
      {content}
    </Panel>
  );
}
