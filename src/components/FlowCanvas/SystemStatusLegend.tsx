import { Panel, type Node } from '@xyflow/react';
import type { FlowNodeData } from '../../types/flow';
import {
  countSystemStatus,
  SYSTEM_STATUS_COLORS,
  SYSTEM_STATUS_OPTIONS,
  type SystemStatusFilter,
} from '../../utils/systemStatus';

interface Props {
  nodes: Node<FlowNodeData>[];
  panelVisible: boolean;
  /** S0 R4：嵌入右下唯一堆叠容器时为 true（只渲染卡片内容，不包裹独立 <Panel> 也不单独施加避让） */
  embedded?: boolean;
  /** 当前激活的筛选状态（纯视图态，不触发 dirty） */
  activeFilter?: SystemStatusFilter | null;
  /** 点击图例项或清除按钮时触发 */
  onToggleFilter?: (filter: SystemStatusFilter | null) => void;
  /** S3：打开泳道级盘点汇总抽屉 */
  onOpenSummary?: () => void;
  /** v1.23.2：就地收起右下角图例卡 */
  onCollapse?: () => void;
}

// 当前页的受控 nodes 来自 FlowCanvas。Panel 不在导出图片使用的 viewport 内。
export function SystemStatusLegend({
  nodes,
  panelVisible,
  embedded = false,
  activeFilter = null,
  onToggleFilter,
  onOpenSummary,
  onCollapse,
}: Props) {
  const counts = countSystemStatus(nodes);
  if (!counts) return null;

  const interactive = Boolean(onToggleFilter);

  const content = (
    <>
      <div className="system-status-legend__header">
        <strong>系统现状</strong>
        <div className="system-status-legend__actions">
          {interactive && activeFilter ? (
            <button
              type="button"
              className="system-status-legend__clear"
              onClick={() => onToggleFilter?.(null)}
              data-testid="system-status-filter-clear"
            >
              清除筛选
            </button>
          ) : interactive ? (
            <span className="system-status-legend__hint">点击筛选</span>
          ) : null}
          {onOpenSummary && (
            <button
              type="button"
              className="system-status-legend__summary-btn"
              onClick={onOpenSummary}
              title="按泳道汇总系统覆盖率并支持复制 Markdown"
              data-testid="legend-open-summary"
            >
              汇总
            </button>
          )}
          {onCollapse && (
            <button
              type="button"
              className="system-status-legend__collapse-btn"
              onClick={onCollapse}
              title="收起系统现状面板"
              aria-label="收起系统现状面板"
              data-testid="legend-collapse-btn"
            >
              −
            </button>
          )}
        </div>
      </div>
      {SYSTEM_STATUS_OPTIONS.map(({ value, label }) => {
        const key: SystemStatusFilter = value ?? 'unmarked';
        const count = counts[key];
        const isActive = activeFilter === key;

        if (!interactive) {
          return (
            <span key={label} data-status={key}>
              <i aria-hidden="true" style={value && SYSTEM_STATUS_COLORS[value]} />
              {label}
              <b>{count}</b>
            </span>
          );
        }

        return (
          <button
            key={label}
            type="button"
            className={`system-status-legend__item${isActive ? ' active' : ''}`}
            data-status={key}
            aria-pressed={isActive}
            disabled={count === 0 && !isActive}
            onClick={() => onToggleFilter?.(isActive ? null : key)}
            title={isActive ? `取消「${label}」高亮` : `仅高亮「${label}」节点`}
          >
            <i aria-hidden="true" style={value && SYSTEM_STATUS_COLORS[value]} />
            <span className="system-status-legend__label">{label}</span>
            <b>{count}</b>
          </button>
        );
      })}
    </>
  );

  const interactiveClass = interactive ? ' system-status-legend--interactive' : '';

  if (embedded) {
    return (
      <div
        className={`system-status-legend system-status-legend--embedded${interactiveClass}`}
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
      className={`system-status-legend${interactiveClass}${panelVisible ? ' with-detail-panel' : ''}`}
      aria-label="系统现状统计"
    >
      {content}
    </Panel>
  );
}
