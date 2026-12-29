import type { Node } from '@xyflow/react';
import type { FlowNodeData } from '../types/flow';
import { getLaneOf } from './lanes';
import { supportsSystemStatus, validSystemStatus } from './systemStatus';

export interface InventoryCountsRow {
  laneId: string | null;
  laneName: string;
  present: number;
  trace: number;
  absent: number;
  unmarked: number;
  total: number;
  /** 系统里有占全部业务节点比例；total === 0 时为 null（UI 显示「—」，闭环 S0 R8） */
  coverageRate: number | null;
}

export interface InventorySummaryResult {
  total: InventoryCountsRow;
  rows: InventoryCountsRow[];
}

function makeEmptyRow(laneId: string | null, laneName: string): InventoryCountsRow {
  return {
    laneId,
    laneName,
    present: 0,
    trace: 0,
    absent: 0,
    unmarked: 0,
    total: 0,
    coverageRate: null,
  };
}

function finalizeRow(row: InventoryCountsRow): InventoryCountsRow {
  const total = row.present + row.trace + row.absent + row.unmarked;
  return {
    ...row,
    total,
    coverageRate: total > 0 ? row.present / total : null,
  };
}

export function formatCoveragePercent(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return '—';
  return `${Math.round(rate * 100)}%`;
}

/**
 * 按当前页完整节点数组构建泳道级系统现状盘点汇总（闭环 S0 R8）：
 * - 独立扫描，不依赖 countSystemStatus 的 null 短路（全未标注时仍返回完整总量）；
 * - 包含折叠分组内的隐藏子节点、排除已废弃节点、仅统计 supportsSystemStatus 四类业务节点；
 * - 泳道归属严格复用 getLaneOf（与可见泳道口径一致），保留空泳道并按 X 坐标升序排列。
 */
export function buildInventorySummary(nodes: readonly Node<FlowNodeData>[]): InventorySummaryResult {
  const visibleLanes = nodes
    .filter((n) => n.type === 'lane' && !n.hidden)
    .slice()
    .sort((a, b) => (a.position.x - b.position.x) || (a.position.y - b.position.y));

  const rowMap = new Map<string, InventoryCountsRow>();
  for (const lane of visibleLanes) {
    rowMap.set(lane.id, makeEmptyRow(lane.id, lane.data?.name || '未命名泳道'));
  }

  const unassigned = makeEmptyRow(null, '未归属泳道');
  const total = makeEmptyRow('__total__', '全部业务节点');

  for (const node of nodes) {
    if (!supportsSystemStatus(node.data?.type ?? '') || node.data?.is_deprecated === true) {
      continue;
    }
    const statusKey = validSystemStatus(node.data?.systemStatus) ?? 'unmarked';
    const lane = getLaneOf(node, nodes);
    const targetRow = lane && rowMap.has(lane.id) ? rowMap.get(lane.id)! : unassigned;

    targetRow[statusKey]++;
    total[statusKey]++;
  }

  const rows = visibleLanes.map((lane) => finalizeRow(rowMap.get(lane.id)!));
  const finalizedUnassigned = finalizeRow(unassigned);
  if (finalizedUnassigned.total > 0) {
    rows.push(finalizedUnassigned);
  }

  return {
    total: finalizeRow(total),
    rows,
  };
}

export function formatInventoryMarkdown(sheetName: string, summary: InventorySummaryResult): string {
  const safeName = (sheetName || '当前页签').replace(/\|/g, '\\|');
  const lines: string[] = [
    `### ${safeName} · 系统现状盘点汇总`,
    '',
    '| 泳道 | 业务节点数 | 系统里有 | 只有痕迹 | 系统没有 | 未标注 | 系统覆盖率 |',
    '|---|---:|---:|---:|---:|---:|---:|',
  ];

  for (const row of summary.rows) {
    const label = row.laneName.replace(/\|/g, '\\|');
    lines.push(
      `| ${label} | ${row.total} | ${row.present} | ${row.trace} | ${row.absent} | ${row.unmarked} | ${formatCoveragePercent(row.coverageRate)} |`,
    );
  }

  const t = summary.total;
  lines.push(
    `| **合计** | **${t.total}** | **${t.present}** | **${t.trace}** | **${t.absent}** | **${t.unmarked}** | **${formatCoveragePercent(t.coverageRate)}** |`,
  );
  return lines.join('\n');
}
