import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { Node } from '@xyflow/react';
import type { UserPublic } from '../auth/api.ts';
import type { FlowNodeData } from '../types/flow.ts';
import { canLayoutNodes, getLayoutedNodes } from '../utils/layout.ts';
import { alignSelectedNodes, canAlignNodes } from './useNodeAlignment.ts';
import { pickNodesForNewGroup, planAddToGroup, planCreateGroup } from './groupMembership.ts';

const user: UserPublic = { id: 7, username: 'alice', nickname: 'Alice', role: 'user' };
const admin: UserPublic = { ...user, role: 'admin' };
type FlowNode = Node<FlowNodeData>;

function node(id: string, x: number, y: number, width: number, height: number,
  type: 'process' | 'group' | 'lane' | 'text' = 'process', owner = user.id): FlowNode {
  return {
    id, type: type === 'process' ? 'custom' : type, position: { x, y },
    data: { id, name: id, type, expandable: false, creator_id: owner },
    selected: true, measured: { width, height },
  };
}

const lane = node('l', -1000, -500, 5000, 5000, 'lane', 8);
const a = node('a', 10, 100, 20, 50);
const b = node('b', 110, 140, 40, 30, 'text');
const c = node('c', 300, 330, 60, 10);
const group = node('g', 300, 300, 500, 600, 'group');
const child = { ...a, parentId: group.id };
const locked = { ...child, data: { ...child.data, __canEdit: true, creator_id: 8 } };
const collapsed = { ...group, data: { ...group.data, collapsed: true } };

describe('S4 自动布局', () => {
  const edges = [{ id: 'ab', source: a.id, target: b.id }];

  it('泳道不参与布局，单端缺失和泳道关联的边不影响结果，原顺序不变', () => {
    const initial = [a, lane, b];
    const next = getLayoutedNodes(initial, [
      ...edges, { id: 'la', source: 'l', target: 'a' }, { id: 'bx', source: 'b', target: 'missing' },
    ]);
    assert.deepEqual(next.map((n) => n.id), ['a', 'l', 'b']);
    assert.equal(next[1], lane);
    assert.deepEqual([next[0], next[2]], getLayoutedNodes([a, b], edges));
    assert.ok(next[1].position.x === -1000 && next[1].position.y === -500);
    assert.ok(next[0].position.y < next[2].position.y);
    assert.deepEqual(getLayoutedNodes(next, edges), next);
  });

  it('切换画布不会遗留旧节点和旧连线，同名节点也可改方向和反向连线', () => {
    const alone = getLayoutedNodes([a], []);
    getLayoutedNodes([a, b, c], [...edges, { id: 'ca', source: 'c', target: 'a' }]);
    assert.deepEqual(getLayoutedNodes([a], []), alone);
    const [first, second] = getLayoutedNodes([a, b], [{ id: 'ba', source: 'b', target: 'a' }], 'LR');
    assert.ok(second.position.x < first.position.x);
  });

  it('空画布、仅泳道、折叠组及子节点均不写入绝对坐标，展开组整体排布', () => {
    for (const input of [[], [lane], [lane, collapsed, child]]) {
      assert.equal(canLayoutNodes(input, user, true), false);
      assert.equal(getLayoutedNodes(input, edges), input);
    }
    const next = getLayoutedNodes([group, child, b], edges);
    assert.equal(next[1], child);
    assert.notDeepEqual(next[0].position, group.position);
    assert.deepEqual([next[0], next[2]], getLayoutedNodes([group, b], []));
  });

  it('他人泳道不阻挡，有他人的目标节点或组内成员、只读、游客均拒绝', () => {
    assert.ok(canLayoutNodes([lane, group, child, b], user, true));
    assert.ok(!canLayoutNodes([group, locked, b], user, true));
    assert.ok(!canLayoutNodes([{ ...locked, parentId: undefined }, b], user, true));
    assert.ok(!canLayoutNodes([a, b], user, false));
    assert.ok(!canLayoutNodes([a, b], null, true));
    assert.ok(canLayoutNodes([group, locked, b], admin, true));
  });
});

describe('S4 对齐、等距分布', () => {
  for (const [type, axis, expected] of [
    ['left', 'x', [10, 10, 10]], ['center', 'x', [150, 140, 130]], ['right', 'x', [340, 320, 300]],
    ['top', 'y', [100, 100, 100]], ['middle', 'y', [180, 190, 200]], ['bottom', 'y', [290, 310, 330]],
    ['distribute-h', 'x', [10, 155, 300]], ['distribute-v', 'y', [100, 215, 330]],
  ] as const) {
    it(`${type} 的计算与回写均忽略选中的泳道`, () => {
      const input = [a, b, c, lane];
      const next = alignSelectedNodes(input, type, user, true);
      assert.equal(next[3], lane);
      assert.deepEqual(next.slice(0, 3).map((n) => n.position[axis]), expected);
      const other = axis === 'x' ? 'y' : 'x';
      assert.deepEqual(next.map((n) => n.position[other]), input.map((n) => n.position[other]));
    });
  }

  it('实际目标不足或无权移动时，原数组保持不变', () => {
    for (const input of [[lane, a], [group, locked, b], [collapsed, child, c]]) {
      assert.equal(alignSelectedNodes(input, 'left', user, true), input);
    }
    const input = [a, b, lane];
    assert.equal(alignSelectedNodes(input, 'distribute-v', user, true), input);
    assert.equal(alignSelectedNodes(input, 'right', user, false), input);
  });

  it('组内坐标与画布坐标分别计算，不跨父级移动', () => {
    const input = [{ ...group, selected: false }, child, { ...b, parentId: group.id }, c];
    const next = alignSelectedNodes(input, 'right', user, true);
    assert.equal(next[1].position.x, 130);
    assert.equal(next[3], c);
  });

  it('对齐工具栏要求同级至少两项可移动，拒绝跨组、混合作者和只读选区', () => {
    const parent = { ...group, selected: false };
    assert.equal(canAlignNodes([lane, a, b], user, true), true);
    assert.equal(canAlignNodes([lane, a], user, true), false);
    assert.equal(canAlignNodes([parent, child, b], user, true), false);
    assert.equal(canAlignNodes([group, locked, b], user, true), false);
    assert.equal(canAlignNodes([a, b], user, false), false);
    assert.equal(canAlignNodes([a, b], null, true), false);
  });

  const parent = { ...node('parent', 100, 200, 400, 400, 'group'), selected: false };
  const member = (id: string, start: number, length: number): FlowNode => ({
    ...node(id, start, start, length, length), parentId: parent.id, extent: 'parent',
  });
  for (const [axis, center, distribute] of [
    ['x', 'center', 'distribute-h'], ['y', 'middle', 'distribute-v'],
  ] as const) {
    it(`${center} 共用组内可行中心，宽高 360 和 40 的节点不越过 400 的父界`, () => {
      const input = [parent, member('large', 20, 360), member('small', 340, 40)];
      const result = alignSelectedNodes(input, center, user, true);
      // 平均中心 280 会使大节点越界，实际可行中心上限为 220。
      assert.deepEqual(result.slice(1).map(n => n.position[axis]), [40, 200]);
      assert.equal(result[0], parent);
      assert.equal(alignSelectedNodes(result, center, user, true), result);
      const left = alignSelectedNodes([parent, input[1], member('small', 0, 40)], center, user, true);
      assert.deepEqual(left.slice(1).map(n => n.position[axis]), [0, 160]);
    });

    it(`${distribute} 中间节点较大时缩短统一间距，所有成员都在组内`, () => {
      const input = [parent, member('first', 10, 20), member('middle', 70, 260), member('last', 350, 40)];
      const result = alignSelectedNodes(input, distribute, user, true);
      assert.deepEqual(result.slice(1).map(n => n.position[axis]), [10, 140, 270]);
      assert.equal(alignSelectedNodes(result, distribute, user, true), result);
    });
  }

  it('显式限制与父界同时生效，容纳不下孩子时不写入无效坐标', () => {
    const limited = member('limited', 35, 60);
    limited.extent = [[10, 0], [200, 400]];
    const next = alignSelectedNodes([parent, limited, member('other', 300, 60)], 'center', user, true);
    assert.deepEqual(next.slice(1).map(n => n.position.x), [140, 140]);
    const input = [parent, member('wide', 0, 401), member('small', 100, 80)];
    assert.equal(alignSelectedNodes(input, 'center', user, true), input);
  });
});

describe('S4 新建分组', () => {
  it('未授权泳道不参与权限、边界或属性更新，文本框与普通成员均转为相对坐标', () => {
    const input = [lane, a, b];
    assert.deepEqual(pickNodesForNewGroup(input), [a, b]);
    const result = planCreateGroup(input, 'new', (targets) => {
      assert.deepEqual(targets, [a, b]);
      return { x: 10, y: 100, width: 140, height: 70 };
    }, user, true);
    assert.equal(result[0], lane);
    assert.equal(result[0].parentId, undefined);
    assert.equal(result[1].type, 'group');
    assert.deepEqual(result[1].position, { x: -10, y: 40 });
    assert.deepEqual(result.slice(2).map((n) => n.parentId), ['new', 'new']);
    assert.deepEqual(result.slice(2).map((n) => n.position), [{ x: 20, y: 60 }, { x: 120, y: 100 }]);
  });

  it('仅选泳道、无权移动成员时不计算包围盒，不允许使用泳道作为新父组', () => {
    for (const input of [[lane], [b, { ...locked, parentId: undefined }]]) {
      assert.equal(planCreateGroup(input, 'new', () => assert.fail('不应调用'), user, true), input);
    }
    assert.equal(planAddToGroup([lane, a], [a.id], lane.id, admin, true), null);
  });

  it('同时选中旧组和子节点再建组，不残留旧选区，保留原父子关系与泳道对象', () => {
    const input = [lane, group, locked, b];
    const result = planCreateGroup(input, 'new', targets => {
      assert.deepEqual(targets, [b]);
      return { ...b.position, width: 40, height: 30 };
    }, user, true);
    assert.deepEqual(result.filter(n => n.selected), [lane]);
    assert.equal(result[0], lane);
    assert.deepEqual(result.find(n => n.id === group.id), { ...group, selected: false });
    assert.deepEqual(result.find(n => n.id === locked.id), { ...locked, selected: false });
    assert.equal(result.find(n => n.id === b.id)?.parentId, 'new');
    assert.equal(group.selected, true);
  });
});

it('连续点击自动布局，位置与方向不变时返回原数组', () => {
  const edges = [{ id: 'a-b', source: a.id, target: b.id }];
  const once = getLayoutedNodes([lane, a, b], edges);
  assert.strictEqual(getLayoutedNodes(once, edges), once);
  assert.notStrictEqual(getLayoutedNodes(once, edges, 'LR'), once);
});
