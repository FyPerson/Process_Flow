// S0（方案 v0.4 §6「文本框入组」回归 / §4.4 加入分组放宽 / R8）
//
// 缺陷 #2 修好后，加载出来的文本框运行时 type 为 'text'；「加入分组」原先只认 'custom'，
// 放宽到 custom + text，与新建分组入口一致。三项回归（方案 §6 口径）：
//  1. 文本框加入已有分组（planAddToGroup）成功
//  2. 文本框参与新建分组成功（今天用户真正能用的入组入口）
//  3. 文本框从 A 组移到 B 组且旧父分组无编辑权时被拒（权限检查与实际更新使用同一目标集合）
//
// 如实说明：onAddToGroup 当前没有界面调用方（FlowCanvas 未取用），1、3 保护的是这条
// 预留路径（S4 起会用）的纯函数行为，并非用户今天可触发的界面操作。

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Node } from '@xyflow/react';
import type { FlowNodeData } from '../types/flow.ts';
import type { UserPublic } from '../auth/api.ts';
import { planAddToGroup, pickNodesForNewGroup, isGroupableNode } from './groupMembership.ts';

const ADMIN = { id: 1, username: 'admin', role: 'admin' } as UserPublic;
const ALICE = { id: 2, username: 'alice', role: 'user' } as UserPublic;
const BOB = { id: 3, username: 'bob', role: 'user' } as UserPublic;

function group(id: string, creatorId: number, pos = { x: 100, y: 100 }): Node<FlowNodeData> {
  return {
    id,
    type: 'group',
    position: pos,
    data: { id, label: id, name: id, type: 'group', expandable: false, creator_id: creatorId } as unknown as FlowNodeData,
  };
}

function textNode(
  id: string,
  over: Partial<Omit<Node<FlowNodeData>, 'data'>> & { data?: Record<string, unknown> } = {},
): Node<FlowNodeData> {
  const { data, ...rest } = over;
  return {
    id,
    type: 'text',
    position: { x: 150, y: 170 },
    data: { id, name: id, type: 'text', expandable: false, ...(data ?? {}) } as FlowNodeData,
    ...rest,
  };
}

function customNode(id: string, creatorId: number): Node<FlowNodeData> {
  return {
    id,
    type: 'custom',
    position: { x: 10, y: 10 },
    data: { id, name: id, type: 'process', expandable: true, creator_id: creatorId } as FlowNodeData,
  };
}

describe('isGroupableNode', () => {
  it('custom 与 text 可入组；group / lane / 未知类型不可', () => {
    assert.equal(isGroupableNode({ type: 'custom' }), true);
    assert.equal(isGroupableNode({ type: 'text' }), true);
    assert.equal(isGroupableNode({ type: 'group' }), false);
    assert.equal(isGroupableNode({ type: 'lane' }), false);
    assert.equal(isGroupableNode({ type: undefined }), false);
  });
});

describe('S0 回归 1：文本框加入已有分组成功（planAddToGroup，预留路径）', () => {
  it('Bob 新建（__localNew）的文本框加入 Bob 自己的分组 → parentId 指向分组 + 相对坐标', () => {
    const gB = group('g_b', BOB.id, { x: 100, y: 100 });
    const t = textNode('t_new', { data: { __localNew: true } as Partial<FlowNodeData> });
    const out = planAddToGroup([gB, t], ['t_new'], 'g_b', BOB, true);
    assert.ok(out, '文本框入组不应被拒');
    const moved = out.find((n) => n.id === 't_new')!;
    assert.equal(moved.parentId, 'g_b');
    assert.deepEqual(moved.position, { x: 50, y: 70 }, '位置应转成相对父分组的坐标');
    assert.equal(moved.type, 'text', '运行时类型保持 text');
  });

  it('对照：普通 custom 节点入组行为不变', () => {
    const gB = group('g_b', BOB.id);
    const c = customNode('c1', BOB.id);
    const out = planAddToGroup([gB, c], ['c1'], 'g_b', BOB, true);
    assert.ok(out);
    assert.equal(out.find((n) => n.id === 'c1')!.parentId, 'g_b');
  });
});

describe('S0 回归 2：文本框参与新建分组成功', () => {
  it('选中的文本框、普通节点都会被纳入；已有分组 / 已有父节点者被排除', () => {
    const t = textNode('t1', { selected: true });
    const c = { ...customNode('c1', BOB.id), selected: true };
    const g = { ...group('g1', BOB.id), selected: true };
    const child = { ...textNode('t_child', { parentId: 'g1' }), selected: true };
    const unselected = textNode('t_other');
    const picked = pickNodesForNewGroup([t, c, g, child, unselected]);
    assert.deepEqual(picked.map((n) => n.id).sort(), ['c1', 't1']);
  });

  it('只选中一个文本框也能新建分组（至少 1 个）', () => {
    const picked = pickNodesForNewGroup([textNode('t1', { selected: true })]);
    assert.equal(picked.length, 1);
  });
});

describe('S0 回归 3：文本框从 A 组移到 B 组，旧父分组无编辑权时被拒', () => {
  // A 组是 Alice 的；B 组、文本框是 Bob 的（Bob 本人可编辑 B 组与自己的文本框，但无权编辑 A 组）
  const gA = group('g_a', ALICE.id);
  const gB = group('g_b', BOB.id);
  const textInA = textNode('t1', { parentId: 'g_a', data: { creator_id: BOB.id } as Partial<FlowNodeData> });

  it('Bob（对旧父 A 组无编辑权）→ 返回 null，不产生任何更新', () => {
    const out = planAddToGroup([gA, gB, textInA], ['t1'], 'g_b', BOB, true);
    assert.equal(out, null);
  });

  it('管理员可以移动 → parentId 变为 B 组', () => {
    const out = planAddToGroup([gA, gB, textInA], ['t1'], 'g_b', ADMIN, true);
    assert.ok(out);
    assert.equal(out.find((n) => n.id === 't1')!.parentId, 'g_b');
  });

  it('旧父也是 Bob 自己的 → 允许', () => {
    const gA2 = group('g_a', BOB.id);
    const out = planAddToGroup([gA2, gB, textInA], ['t1'], 'g_b', BOB, true);
    assert.ok(out);
    assert.equal(out.find((n) => n.id === 't1')!.parentId, 'g_b');
  });

  it('旧父分组在 nodes 中找不到 → fail-closed', () => {
    const out = planAddToGroup([gB, textInA], ['t1'], 'g_b', BOB, true);
    assert.equal(out, null);
  });

  it('目标分组无编辑权 → 拒绝', () => {
    const t = textNode('t2', { data: { __localNew: true } as Partial<FlowNodeData> });
    const out = planAddToGroup([gA, t], ['t2'], 'g_a', BOB, true);
    assert.equal(out, null);
  });

  it('画布不可写 → 拒绝', () => {
    const t = textNode('t2', { data: { __localNew: true } as Partial<FlowNodeData> });
    assert.equal(planAddToGroup([gB, t], ['t2'], 'g_b', BOB, false), null);
  });
});

describe('S0：权限检查与实际更新使用同一目标集合', () => {
  it('目标集合里有无权编辑的文本框 → 整体拒绝，其余可编辑节点也不更新', () => {
    const gB = group('g_b', BOB.id);
    const mine = textNode('t_mine', { data: { __localNew: true } as Partial<FlowNodeData> });
    const others = textNode('t_alice', { data: { creator_id: ALICE.id } as Partial<FlowNodeData> });
    assert.equal(planAddToGroup([gB, mine, others], ['t_mine', 't_alice'], 'g_b', BOB, true), null);
  });

  it('nodeIds 里混入不可入组类型（如 group / lane）→ 既不做权限检查也不被更新', () => {
    const gB = group('g_b', BOB.id);
    const mine = textNode('t_mine', { data: { __localNew: true } as Partial<FlowNodeData> });
    const lane = { id: 'l1', type: 'lane', position: { x: 0, y: 0 }, data: { id: 'l1', name: 'l', type: 'lane', expandable: false, creator_id: ALICE.id } as unknown as FlowNodeData } as Node<FlowNodeData>;
    const out = planAddToGroup([gB, mine, lane], ['t_mine', 'l1'], 'g_b', BOB, true);
    assert.ok(out, '无权的 lane 不在目标集合内，不应拖累文本框入组');
    assert.equal(out.find((n) => n.id === 'l1')!.parentId, undefined, 'lane 不能被更新');
    assert.equal(out.find((n) => n.id === 't_mine')!.parentId, 'g_b');
  });
});
