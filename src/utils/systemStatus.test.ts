import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Node } from '@xyflow/react';
import type { UserPublic } from '../auth/api.ts';
import type { FlowNodeData, NodeType, SystemStatus } from '../types/flow.ts';
import { hasCommittedEdit } from '../hooks/laneInteractions.ts';
import {
  applyBatchSystemStatus,
  applySystemStatus,
  canBatchSetSystemStatus,
  countStorageSystemStatus,
  countSystemStatus,
  getBatchSystemStatusEligibleNodes,
  matchesSystemStatusFilter,
  SYSTEM_STATUS_COLORS,
} from './systemStatus.ts';

const author: UserPublic = { id: 1, username: 'author', nickname: 'author', role: 'user' };
const other: UserPublic = { ...author, id: 2, username: 'other' };
const admin: UserPublic = { ...other, role: 'admin' };
const types = ['process', 'data', 'decision', 'subprocess'] as const;
function example(type: NodeType, status?: SystemStatus): Node<FlowNodeData> {
  return {
    id: type, type: 'custom', position: { x: 20, y: 10 },
    data: {
      id: type, type, name: '案例', creator_id: author.id, expandable: false,
      backgroundColor: '#ead100', ...(status && { systemStatus: status }),
    },
    style: { background: '#111111', backgroundColor: '#999999', borderColor: '#222222' },
  };
}

describe('系统现状图例', () => {
  it('空画布、未标注、仅废弃节点或非业务节点带标注时隐藏', () => {
    const retired = example('data', 'trace');
    retired.data.is_deprecated = true;
    assert.equal(countSystemStatus([]), null);
    assert.equal(countSystemStatus(types.map(t => example(t))), null);
    assert.equal(countSystemStatus([retired, example('process')]), null);
    assert.equal(countSystemStatus([example('terminator', 'present'), example('group', 'absent'), example('text')]), null);
  });

  it('四类数量合计等于业务节点数，计入折叠子节点，排除废弃与辅助节点', () => {
    const retired = example('decision', 'present');
    retired.data.is_deprecated = true;
    const counts = countSystemStatus([
      example('process', 'present'), example('decision', 'absent'),
      { ...example('subprocess', 'trace'), hidden: true, parentId: 'group' },
      example('data'), example('terminator'), example('group'), example('text'), retired,
    ]);
    assert.deepEqual(counts, { present: 1, absent: 1, trace: 1, unmarked: 1 });
    assert.equal(Object.values(counts).reduce((sum, v) => sum + v, 0), 4);
  });

  it('只有隐藏的分组子节点有标注时仍显示统计', () => {
    assert.deepEqual(countSystemStatus([{ ...example('data', 'trace'), hidden: true, parentId: 'group' }]),
      { present: 0, absent: 0, trace: 1, unmarked: 0 });
  });

  it('系统里有为绿底实线，系统没有和只有痕迹共用灰底虚线', () => {
    assert.deepEqual(SYSTEM_STATUS_COLORS.present,
      { backgroundColor: '#dcfce7', borderColor: '#16a34a', borderStyle: 'solid' });
    assert.deepEqual(SYSTEM_STATUS_COLORS.absent,
      { backgroundColor: '#f1f5f9', borderColor: '#94a3b8', borderStyle: 'dashed' });
    assert.deepEqual(SYSTEM_STATUS_COLORS.trace, SYSTEM_STATUS_COLORS.absent);
  });
});

describe('系统现状编辑', () => {
  for (const type of types) {
    it(type + ' 的状态修改、切换、清除均保持节点原始样式和底色', () => {
      const nodes = [example(type)];
      const original = structuredClone(nodes);
      let next = nodes;
      for (const status of ['present', 'absent', 'trace'] as const) {
        next = applySystemStatus(next, type, status, author, true);
        assert.equal(next[0].data.systemStatus, status);
        assert.equal(next[0].style, nodes[0].style);
        assert.equal(next[0].data.backgroundColor, original[0].data.backgroundColor);
        assert.equal(countSystemStatus(next)?.[status], 1);
        assert.equal(applySystemStatus(next, type, status, author, true), next);
      }
      const cleared = applySystemStatus(next, type, undefined, author, true);
      assert.deepEqual(cleared, original);
      assert.deepEqual(nodes, original);
      assert.equal(countSystemStatus(cleared), null);
    });
  }

  it('无节点、类型不允许、未知值均不更新，不生成多余历史', () => {
    const nodes = [example('terminator'), example('text'), example('group'), example('data')];
    for (const id of ['terminator', 'text', 'group', 'missing']) {
      assert.equal(applySystemStatus(nodes, id, 'present', admin, true), nodes);
    }
    assert.equal(applySystemStatus(nodes, 'data', 'bad' as SystemStatus, admin, true), nodes);
  });

  it('依据最新节点作者和画布权限复核，忽略过期的 __canEdit，清除和设置走同一条路径', () => {
    const nodes = [example('process', 'present')];
    nodes[0].data.__canEdit = true;
    for (const value of ['absent', undefined] as const) {
      assert.equal(applySystemStatus(nodes, 'process', value, null, true), nodes);
      assert.equal(applySystemStatus(nodes, 'process', value, other, true), nodes);
      assert.equal(applySystemStatus(nodes, 'process', value, admin, false), nodes);
      assert.equal(applySystemStatus(nodes, 'process', value, admin, true)[0].data.systemStatus, value);
    }
  });
});

it('无效状态仍计入母集，拒绝和同值更新不写历史，单次改变才写历史', () => {
  const invalid = example('decision');
  Object.assign(invalid.data, { systemStatus: 'legacy' });
  const before = [example('process', 'present'), invalid];
  assert.deepEqual(countSystemStatus(before), { present: 1, absent: 0, trace: 0, unmarked: 1 });
  assert.equal(hasCommittedEdit(before, applySystemStatus(before, 'process', 'trace', other, true), 'process'), false);
  assert.equal(hasCommittedEdit(before, applySystemStatus(before, 'process', 'present', author, true), 'process'), false);
  const next = applySystemStatus(before, 'process', 'trace', author, true);
  assert.equal(hasCommittedEdit(before, next, null), false, '外部替换没有本地编辑意图');
  assert.equal(hasCommittedEdit(before, next, 'decision'), false, '只处理当前操作目标');
  assert.equal(hasCommittedEdit(before, next, 'process'), true);
  assert.equal(hasCommittedEdit(next, next, 'process'), false);
});

describe('3A 多选批量系统现状标注', () => {
  function selectedExample(
    id: string,
    type: NodeType,
    opts?: { status?: SystemStatus; creatorId?: number; deprecated?: boolean; selected?: boolean; hidden?: boolean },
  ): Node<FlowNodeData> {
    return {
      id,
      type: type === 'group' ? 'group' : type === 'text' ? 'text' : type === 'lane' ? 'lane' : 'custom',
      selected: opts?.selected ?? true,
      hidden: opts?.hidden,
      position: { x: 0, y: 0 },
      data: {
        id,
        type,
        name: id,
        creator_id: opts?.creatorId ?? author.id,
        expandable: false,
        backgroundColor: '#fef9c3',
        ...(opts?.status ? { systemStatus: opts.status } : {}),
        ...(opts?.deprecated ? { is_deprecated: true } : {}),
      },
      style: { backgroundColor: '#ffffff' },
    };
  }

  it('单选不显示批量标注；多选且至少 1 个可编辑业务节点时才显示；只读画布始终隐藏', () => {
    const single = [selectedExample('n1', 'process')];
    assert.equal(canBatchSetSystemStatus(single, author, true), false);

    const multi = [selectedExample('n1', 'process'), selectedExample('n2', 'decision')];
    assert.equal(canBatchSetSystemStatus(multi, author, true), true);
    assert.equal(canBatchSetSystemStatus(multi, author, false), false);
    assert.equal(canBatchSetSystemStatus(multi, other, true), false);
    assert.equal(canBatchSetSystemStatus(multi, admin, true), true);

    const nonBusiness = [selectedExample('t1', 'terminator'), selectedExample('tx1', 'text')];
    assert.equal(canBatchSetSystemStatus(nonBusiness, admin, true), false);
  });

  it('批量标注只改可编辑未废弃业务节点，跳过非作者/废弃/非业务/隐藏节点，保留原有底色和样式', () => {
    const nodes = [
      selectedExample('n1', 'process'),
      selectedExample('n2', 'decision', { status: 'absent' }),
      selectedExample('n3_other', 'process', { creatorId: other.id }),
      selectedExample('n4_dep', 'data', { deprecated: true }),
      selectedExample('n5_term', 'terminator'),
      selectedExample('n6_text', 'text'),
      selectedExample('n7_unselected', 'process', { selected: false }),
      selectedExample('n8_hidden', 'process', { hidden: true }),
    ];

    assert.deepEqual(
      getBatchSystemStatusEligibleNodes(nodes, author, true).map((n) => n.id),
      ['n1', 'n2'],
    );

    const res = applyBatchSystemStatus(nodes, 'present', author, true);
    assert.equal(res.eligibleCount, 2);
    assert.equal(res.updatedCount, 2);
    assert.equal(res.skippedCount, 4); // n3_other, n4_dep, n5_term, n6_text
    assert.equal(res.nodes[0].data.systemStatus, 'present');
    assert.equal(res.nodes[1].data.systemStatus, 'present');
    assert.equal(res.nodes[0].data.backgroundColor, '#fef9c3');
    assert.equal(res.nodes[0].style, nodes[0].style);
    assert.equal(res.nodes[2].data.systemStatus, undefined);
    assert.equal(res.nodes[3].data.systemStatus, undefined);
    assert.equal(res.nodes[4].data.systemStatus, undefined);
    assert.equal(res.nodes[6].data.systemStatus, undefined);
    assert.equal(res.nodes[7].data.systemStatus, undefined);

    // 重复设为同一状态：不产生新数组（避免多余 undo 历史与 dirty）
    const repeat = applyBatchSystemStatus(res.nodes, 'present', author, true);
    assert.equal(repeat.nodes, res.nodes);
    assert.equal(repeat.updatedCount, 0);
    assert.equal(repeat.eligibleCount, 2);

    // 批量清除标注
    const cleared = applyBatchSystemStatus(res.nodes, undefined, author, true);
    assert.equal(cleared.updatedCount, 2);
    assert.equal('systemStatus' in cleared.nodes[0].data, false);
    assert.equal('systemStatus' in cleared.nodes[1].data, false);
  });

  it('非法状态值被 fail-closed 拒绝，返回原引用', () => {
    const nodes = [selectedExample('n1', 'process'), selectedExample('n2', 'data')];
    const res = applyBatchSystemStatus(nodes, 'invalid' as SystemStatus, admin, true);
    assert.equal(res.nodes, nodes);
    assert.equal(res.updatedCount, 0);
  });
});

describe('3B 系统现状筛选匹配与存储态统计', () => {
  it('matchesSystemStatusFilter 仅匹配未废弃业务节点', () => {
    const p = example('process', 'present');
    const u = example('data');
    const dep = example('process', 'present');
    dep.data.is_deprecated = true;
    const term = example('terminator', 'present');

    assert.equal(matchesSystemStatusFilter(p, 'present'), true);
    assert.equal(matchesSystemStatusFilter(p, 'absent'), false);
    assert.equal(matchesSystemStatusFilter(u, 'unmarked'), true);
    assert.equal(matchesSystemStatusFilter(dep, 'present'), false);
    assert.equal(matchesSystemStatusFilter(term, 'present'), false);
  });

  it('countStorageSystemStatus 与 countSystemStatus 口径一致', () => {
    assert.equal(countStorageSystemStatus([{ type: 'process' }, { type: 'text' }]), null);
    assert.deepEqual(
      countStorageSystemStatus([
        { type: 'process', systemStatus: 'present' },
        { type: 'decision', systemStatus: 'absent' },
        { type: 'data', systemStatus: 'trace' },
        { type: 'subprocess' },
        { type: 'process', systemStatus: 'present', is_deprecated: true },
        { type: 'terminator', systemStatus: 'present' },
      ]),
      { present: 1, absent: 1, trace: 1, unmarked: 1 },
    );
  });
});
