import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Node } from '@xyflow/react';
import type { FlowNodeData } from '../types/flow';
import {
  diffSheetNodes,
  matchBaselineSheet,
  MAX_DIFF_BASELINE_BYTES,
  parseBaselineProjectJson,
} from './canvasDiff.ts';

function makeRfNode(
  id: string,
  name: string,
  x: number,
  y: number,
  extraData: Partial<FlowNodeData> = {},
): Node<FlowNodeData> {
  return {
    id,
    type: 'custom',
    position: { x, y },
    data: {
      id,
      name,
      type: 'process',
      expandable: false,
      ...extraData,
    },
  };
}

describe('parseBaselineProjectJson & diffSheetNodes（S2 + 复审 R2）', () => {
  it('拒绝超过 2MB 的输入、非 v2 结构、重复页签 ID、重复节点 ID 与非有限坐标', () => {
    assert.throws(() => parseBaselineProjectJson('x'.repeat(MAX_DIFF_BASELINE_BYTES + 1)), /2MB/);
    assert.throws(() => parseBaselineProjectJson('not json'), /语法错误/);
    assert.throws(
      () => parseBaselineProjectJson(JSON.stringify({ version: 1, name: 'old', sheets: [] })),
      /结构不合法/,
    );
    assert.throws(
      () =>
        parseBaselineProjectJson(
          JSON.stringify({
            version: 2,
            name: 'dupSheet',
            sheets: [
              { id: 's1', name: 'A', nodes: [] },
              { id: 's1', name: 'B', nodes: [] },
            ],
          }),
        ),
      /重复页签/,
    );
    assert.throws(
      () =>
        parseBaselineProjectJson(
          JSON.stringify({
            version: 2,
            name: 'dupNode',
            sheets: [
              {
                id: 's1',
                name: 'A',
                nodes: [
                  { id: 'n1', name: 'A', type: 'process', position: { x: 0, y: 0 } },
                  { id: 'n1', name: 'B', type: 'process', position: { x: 10, y: 10 } },
                ],
              },
            ],
          }),
        ),
      /重复节点/,
    );
  });

  it('准确识别新增、修改（名称/现状/描述/废弃）、仅位移、删除与未变化，并忽略泳道', () => {
    const baseline = parseBaselineProjectJson(
      JSON.stringify({
        version: 2,
        name: '系统迭代 v1.211.0',
        sheets: [
          {
            id: 'sheet_1',
            name: '主流程',
            nodes: [
              { id: 'lane1', name: '泳道1', type: 'lane', position: { x: 0, y: 0 } },
              { id: 'n_same', name: '建单', type: 'process', position: { x: 10, y: 10 }, systemStatus: 'present' },
              { id: 'n_mod', name: '受理', type: 'process', position: { x: 10, y: 100 }, systemStatus: 'absent' },
              { id: 'n_move', name: '开发', type: 'process', position: { x: 10, y: 200 }, systemStatus: 'present' },
              { id: 'n_del', name: '旧步骤', type: 'process', position: { x: 10, y: 300 } },
            ],
          },
        ],
      }),
    );

    const matched = matchBaselineSheet(baseline, 'sheet_1', '主流程');
    assert.equal(matched.id, 'sheet_1');

    const current: Node<FlowNodeData>[] = [
      { id: 'lane1', type: 'lane', position: { x: 0, y: 0 }, data: { id: 'lane1', name: '改名泳道', type: 'lane', expandable: false } },
      makeRfNode('n_same', '建单', 12, 11, { systemStatus: 'present' }), // <5px 微调仍算未变
      makeRfNode('n_mod', '受理审核', 10, 100, { systemStatus: 'present', detailConfig: { description: '补充说明' } }),
      makeRfNode('n_move', '开发', 60, 200, { systemStatus: 'present' }), // >=5px 归入 moved
      makeRfNode('n_add', '新功能直派', 10, 400, { systemStatus: 'present' }),
    ];

    const diff = diffSheetNodes(baseline.name, matched, current);
    assert.equal(diff.unchangedCount, 1);
    assert.deepEqual(diff.added.map((x) => x.id), ['n_add']);
    assert.deepEqual(diff.modified.map((x) => x.id), ['n_mod']);
    assert.deepEqual(diff.moved.map((x) => x.id), ['n_move']);
    assert.deepEqual(diff.removed.map((x) => x.id), ['n_del']);
    assert.equal(diff.overlayByNodeId.get('n_add'), 'added');
    assert.equal(diff.overlayByNodeId.get('n_mod'), 'modified');
    assert.equal(diff.overlayByNodeId.has('n_move'), false);
    assert.ok(diff.modified[0].changes.some((c) => c.field === '系统现状' && c.before === '系统没有' && c.after === '系统里有'));
  });
});
