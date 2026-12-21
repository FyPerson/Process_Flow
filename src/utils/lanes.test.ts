import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Node } from '@xyflow/react';
import type { FlowNodeData } from '../types/flow.ts';
import type { UserPublic } from '../auth/api.ts';
import { absoluteCenter, createLane, getLaneOf } from './lanes.ts';

const user = { id: 5, username: 'reviewer', role: 'user' } as UserPublic;
const step: Node<FlowNodeData> = {
  id: 'n', type: 'custom', position: { x: 40, y: 30 },
  measured: { width: 20, height: 20 }, style: { width: 350, height: 50 },
  data: { id: 'n', name: '节点', type: 'process', expandable: false },
};
const origin = { x: 0, y: 0 };
const lane = createLane([], 'b', origin, user);

describe('所属泳道与新建位置', () => {
  it('中心点落在共边时属于右侧或下侧泳道，标题也算', () => {
    const right = { ...lane, id: 'r', position: { x: 50, y: 40 } };
    assert.equal(getLaneOf(step, [{ ...lane, height: 40 }, { ...lane, width: 50 }, right]), right);
  });
  it('面积优先、同面积按 ID，隐藏不计，数组顺序不影响结果', () => {
    const small = { ...lane, width: 120, id: 'small' };
    const other = { ...lane, id: 'a' };
    assert.equal(getLaneOf(step, [other, lane, small]), small);
    assert.equal(getLaneOf(step, [lane, other, { ...small, hidden: true }]), other);
    assert.equal(getLaneOf(step, [other, lane]), other);
    assert.equal(getLaneOf(step, []), null);
    assert.equal(getLaneOf(lane, [other]), null);
  });
  it('分组位移、泳道调整位置或尺寸后立即重算', () => {
    const parent = { ...step, id: 'g', type: 'group', position: { x: 400, y: 0 } };
    const child = { ...step, parentId: 'g' };
    const moved = { ...lane, position: { x: 300, y: 0 } };
    assert.equal(getLaneOf(child, [lane, parent]), null);
    assert.equal(getLaneOf(child, [moved, parent]), moved);
    assert.equal(getLaneOf(child, [{ ...moved, width: 140 }, parent]), null);
    assert.equal(getLaneOf(child, [lane, { ...parent, position: origin }]), lane);
  });
  it('首条在视口，后续紧接最右侧并继承其高度和纵坐标，作者由保存时分配', () => {
    const last = { ...lane, position: { x: 55, y: -44 }, width: 410, height: 900 };
    const next = createLane([last, lane], 'n_new', { x: 80, y: 5 }, user);
    assert.deepEqual(lane.position, origin);
    assert.deepEqual(next.position, { x: 465, y: -44 });
    assert.equal(next.height, 900);
    assert.equal(next.data.__localNew, true);
    assert.equal(next.data.__canEdit, true);
    assert.equal(Object.hasOwn(next.data, 'creator_id'), false);
    assert.equal(next.draggable, true);
    assert.equal(next.zIndex, -2000);
    assert.notEqual(next.data.name, last.data.name);
  });
});

it('小数共边不被 DOM 取整截断', () => {
  const left = { ...lane, width: 320.5, measured: { width: 320, height: 560 } };
  const right = createLane([left], 'next', origin, user);
  assert.equal(right.position.x, 320.5);
  const node = { ...step, position: { x: 310.25, y: 10 } };
  assert.equal(getLaneOf(node, [left, right]), left);
  assert.equal(getLaneOf({ ...node, position: { x: 310.5, y: 10 } }, [left, right]), right);
});

it('组内越界旧坐标按可见边界计算中心', () => {
  const group = { ...step, id: 'g', type: 'group', position: origin, measured: {width: 400, height: 200} };
  const node = { ...step, parentId: 'g', position: {x: 100, y: 10}, extent: 'parent' as const, measured: { width: 360, height: 30 } };
  assert.deepEqual(absoluteCenter(node, [group]), {x:220, y:25});
  assert.equal(getLaneOf(node, [group, { ...lane, width: 250 }])?.id, lane.id);
});
