import { useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Node } from '@xyflow/react';
import type { FlowNodeData } from '../../types/flow';
import {
  buildInventorySummary,
  formatCoveragePercent,
  formatInventoryMarkdown,
} from '../../utils/inventorySummary';
import type { SystemStatusFilter } from '../../utils/systemStatus';
import { useModalFocusTrap } from '../ui';

interface InventorySummaryDrawerProps {
  open: boolean;
  sheetName: string;
  nodes: readonly Node<FlowNodeData>[];
  activeFilter: SystemStatusFilter | null;
  onSelectGlobalFilter: (filter: SystemStatusFilter | null) => void;
  onClose: () => void;
}

const FILTER_COLS: Array<{ key: SystemStatusFilter; label: string; tone: string }> = [
  { key: 'present', label: '系统里有', tone: 'present' },
  { key: 'trace', label: '只有痕迹', tone: 'trace' },
  { key: 'absent', label: '系统没有', tone: 'absent' },
  { key: 'unmarked', label: '未标注', tone: 'unmarked' },
];

export function InventorySummaryDrawer({
  open,
  sheetName,
  nodes,
  activeFilter,
  onSelectGlobalFilter,
  onClose,
}: InventorySummaryDrawerProps) {
  const [copyFeedback, setCopyFeedback] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  useModalFocusTrap({
    active: open,
    containerRef: dialogRef,
    initialFocusRef: closeBtnRef,
    onEscape: onClose,
  });

  const summary = useMemo(() => (open ? buildInventorySummary(nodes) : null), [open, nodes]);

  if (!open || !summary) return null;

  const t = summary.total;
  const pct = (n: number) => (t.total > 0 ? `${((n / t.total) * 100).toFixed(1)}%` : '0%');

  const handleCopyMarkdown = async () => {
    const md = formatInventoryMarkdown(sheetName, summary);
    let copied = false;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(md);
        copied = true;
      }
    } catch {
      // 部分内网浏览器或未授剪贴板写权限时降级到 execCommand
    }
    if (!copied) {
      try {
        const ta = document.createElement('textarea');
        ta.value = md;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        copied = document.execCommand('copy');
        ta.remove();
      } catch {
        copied = false;
      }
    }
    setCopyFeedback(copied ? '已复制 Markdown 盘点汇总表' : '复制失败，请检查浏览器剪贴板权限');
    window.setTimeout(() => setCopyFeedback(null), 2400);
  };

  return createPortal(
    <div className="enhance-modal-backdrop" role="presentation" onClick={onClose}>
      <div
        ref={dialogRef}
        className="enhance-modal enhance-modal--wide"
        role="dialog"
        aria-modal="true"
        aria-labelledby="inventory-summary-title"
        onClick={(e) => e.stopPropagation()}
        data-testid="inventory-summary-modal"
      >
        <div className="enhance-modal__header">
          <div>
            <h3 id="inventory-summary-title" className="enhance-modal__title">
              泳道级系统现状盘点汇总 · {sheetName || '当前页签'}
            </h3>
            <p className="enhance-modal__subtitle">
              统计全部未废弃业务节点（含折叠分组内节点）。点击任意状态按钮将按<strong>整页范围</strong>联动图例高亮筛选。
            </p>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="enhance-modal__close"
            onClick={onClose}
            aria-label="关闭盘点汇总窗口"
          >
            ✕
          </button>
        </div>

        <div className="enhance-modal__body">
          <div className="inventory-overview-card">
            <div className="inventory-overview-head">
              <div>
                <span className="inventory-overview-label">整页业务节点</span>
                <strong className="inventory-overview-num" data-testid="inventory-total-count">
                  {t.total}
                </strong>
              </div>
              <div>
                <span className="inventory-overview-label">系统覆盖率（系统里有 / 总数）</span>
                <strong className="inventory-overview-rate" data-testid="inventory-total-rate">
                  {formatCoveragePercent(t.coverageRate)}
                </strong>
              </div>
              <div className="inventory-filter-actions">
                {FILTER_COLS.map((col) => {
                  const isActive = activeFilter === col.key;
                  const count = t[col.key];
                  return (
                    <button
                      key={col.key}
                      type="button"
                      className={`inventory-pill is-${col.tone}${isActive ? ' active' : ''}`}
                      aria-pressed={isActive}
                      disabled={count === 0 && !isActive}
                      onClick={() => onSelectGlobalFilter(isActive ? null : col.key)}
                      title={`点击按整页高亮筛选「${col.label}」节点`}
                      data-testid={`inventory-filter-${col.key}`}
                    >
                      {col.label} <b>{count}</b>
                    </button>
                  );
                })}
                {activeFilter && (
                  <button
                    type="button"
                    className="enhance-btn-ghost"
                    onClick={() => onSelectGlobalFilter(null)}
                  >
                    清除整页筛选
                  </button>
                )}
              </div>
            </div>

            {t.total > 0 && (
              <div className="inventory-bar" aria-hidden="true">
                <div className="inventory-bar__seg is-present" style={{ width: pct(t.present) }} />
                <div className="inventory-bar__seg is-trace" style={{ width: pct(t.trace) }} />
                <div className="inventory-bar__seg is-absent" style={{ width: pct(t.absent) }} />
                <div className="inventory-bar__seg is-unmarked" style={{ width: pct(t.unmarked) }} />
              </div>
            )}
          </div>

          <div className="inventory-table-wrap">
            <table className="inventory-table" data-testid="inventory-table">
              <thead>
                <tr>
                  <th>泳道</th>
                  <th>总数</th>
                  <th>系统里有</th>
                  <th>只有痕迹</th>
                  <th>系统没有</th>
                  <th>未标注</th>
                  <th>系统覆盖率</th>
                </tr>
              </thead>
              <tbody>
                {summary.rows.length === 0 ? (
                  <tr>
                    <td colSpan={7} className="inventory-empty">
                      当前页暂无业务节点或泳道
                    </td>
                  </tr>
                ) : (
                  summary.rows.map((row) => (
                    <tr key={row.laneId ?? '__unassigned__'}>
                      <td className="inventory-lane-name">{row.laneName}</td>
                      <td>{row.total}</td>
                      <td>
                        <button
                          type="button"
                          className={`inventory-cell-btn${activeFilter === 'present' ? ' active' : ''}`}
                          disabled={row.present === 0}
                          onClick={() => onSelectGlobalFilter(activeFilter === 'present' ? null : 'present')}
                          title="点击按整页高亮筛选「系统里有」"
                        >
                          {row.present}
                        </button>
                      </td>
                      <td>
                        <button
                          type="button"
                          className={`inventory-cell-btn${activeFilter === 'trace' ? ' active' : ''}`}
                          disabled={row.trace === 0}
                          onClick={() => onSelectGlobalFilter(activeFilter === 'trace' ? null : 'trace')}
                          title="点击按整页高亮筛选「只有痕迹」"
                        >
                          {row.trace}
                        </button>
                      </td>
                      <td>
                        <button
                          type="button"
                          className={`inventory-cell-btn${activeFilter === 'absent' ? ' active' : ''}`}
                          disabled={row.absent === 0}
                          onClick={() => onSelectGlobalFilter(activeFilter === 'absent' ? null : 'absent')}
                          title="点击按整页高亮筛选「系统没有」"
                        >
                          {row.absent}
                        </button>
                      </td>
                      <td>
                        <button
                          type="button"
                          className={`inventory-cell-btn${activeFilter === 'unmarked' ? ' active' : ''}`}
                          disabled={row.unmarked === 0}
                          onClick={() => onSelectGlobalFilter(activeFilter === 'unmarked' ? null : 'unmarked')}
                          title="点击按整页高亮筛选「未标注」"
                        >
                          {row.unmarked}
                        </button>
                      </td>
                      <td className="inventory-rate-cell">{formatCoveragePercent(row.coverageRate)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          {copyFeedback && (
            <div className="enhance-status-box is-ok" role="status" data-testid="inventory-copy-feedback">
              {copyFeedback}
            </div>
          )}
        </div>

        <div className="enhance-modal__footer">
          <button
            type="button"
            className="enhance-btn-secondary"
            onClick={handleCopyMarkdown}
            data-testid="inventory-copy-md-btn"
          >
            复制 Markdown 汇总表
          </button>
          <button type="button" className="enhance-btn-primary" onClick={onClose}>
            完成
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
