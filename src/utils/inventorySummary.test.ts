import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Node } from '@xyflow/react';
import type { FlowNodeData, SystemStatus } from '../types/flow';
import {
  buildInventorySummary,
  formatCoveragePercent,
  formatInventoryMarkdown,
} from './inventorySummary.ts';

function makeLane(id: string, name: string, x: number, width = 300, height = 600, hidden = false): Node<FlowNodeData> {
  return {
    id,
    type: 'lane',
    position: { x, y: 0 },
    width,
    height,
    hidden,
    data: { id, name, type: 'lane', expandable: false },
  };
}

function makeStep(
  id: string,
  x: number,
  y: number,
  status?: SystemStatus,
  extra: Partial<Node<FlowNodeData>> = {},
  extraData: Partial<FlowNodeData> = {},
): Node<FlowNodeData> {
  return {
    id,
    type: 'custom',
    position: { x, y },
    width: 120,
    height: 60,
    data: {
      id,
      name: id,
      type: 'process',
      expandable: false,
      ...(status ? { systemStatus: status } : {}),
      ...extraData,
    },
    ...extra,
  };
}

describe('buildInventorySummary & formatInventoryMarkdown（S3 + R8）', () => {
  it('全未标注画布仍返回完整总量且不返回 null；空泳道覆盖率为 null 并格式化为 —', () => {
    const nodes: Node<FlowNodeData>[] = [
      makeLane('l2', '研发泳道', 300),
      makeLane('l1', '业务泳道', 0),
      makeStep('n1', 50, 80), // 落入 l1，未标注
    ];
    const summary = buildInventorySummary(nodes);
    assert.equal(summary.total.total, 1);
    assert.equal(summary.total.unmarked, 1);
    assert.equal(summary.total.coverageRate, 0);
    // 按 X 坐标排序：l1 在前，空泳道 l2 在后
    assert.equal(summary.rows.length, 2);
    assert.equal(summary.rows[0].laneId, 'l1');
    assert.equal(summary.rows[1].laneId, 'l2');
    assert.equal(summary.rows[1].total, 0);
    assert.equal(summary.rows[1].coverageRate, null);
    assert.equal(formatCoveragePercent(summary.rows[1].coverageRate), '—');
  });

  it('包含折叠分组隐藏子节点、排除废弃节点与起止/文本框节点、未落入泳道归入「未归属泳道」', () => {
    const lane = makeLane('l1', '泳道A', 0, 300, 600);
    const group: Node<FlowNodeData> = {
      id: 'g1',
      type: 'group',
      position: { x: 20, y: 20 },
      width: 200,
      height: 160,
      data: { id: 'g1', name: '分组', type: 'group', expandable: false },
    };
    const hiddenChild = makeStep('c1', 30, 30, 'present', { parentId: 'g1', hidden: true });
    const deprecatedNode = makeStep('d1', 50, 200, 'absent', {}, { is_deprecated: true });
    const termNode: Node<FlowNodeData> = {
      id: 't1',
      type: 'custom',
      position: { x: 50, y: 280 },
      width: 120,
      height: 44,
      data: { id: 't1', name: '开始', type: 'terminator', expandable: false },
    };
    const outsideNode = makeStep('out1', 500, 100, 'trace');

    const summary = buildInventorySummary([lane, group, hiddenChild, deprecatedNode, termNode, outsideNode]);
    assert.equal(summary.total.total, 2);
    assert.equal(summary.total.present, 1);
    assert.equal(summary.total.trace, 1);
    assert.equal(summary.total.absent, 0);
    assert.equal(summary.rows.length, 2);
    assert.equal(summary.rows[0].laneName, '泳道A');
    assert.equal(summary.rows[0].present, 1);
    assert.equal(summary.rows[1].laneId, null);
    assert.equal(summary.rows[1].laneName, '未归属泳道');
    assert.equal(summary.rows[1].trace, 1);

    const md = formatInventoryMarkdown('系统迭代', summary);
    assert.ok(md.includes('| 泳道A | 1 | 1 | 0 | 0 | 0 | 100% |'));
    assert.ok(md.includes('| 未归属泳道 | 1 | 0 | 1 | 0 | 0 | 0% |'));
    assert.ok(md.includes('| **合计** | **2** | **1** | **1** | **0** | **0** | **50%** |'));
  });
});
