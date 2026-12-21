// S0 修复批 H1：文本框改尺寸必须写回 style.width/height，否则保存（text 分支读 style）刷新后回到旧尺寸

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Node } from '@xyflow/react';
import type { FlowNodeData } from '../../types/flow.ts';
import type { UserPublic } from '../../auth/api.ts';
import { applyTextResize } from './applyTextResize.ts';
import { storageNodeToFlowNode, type LoadedStorageNode } from '../../pages/BusinessFlowVisualization/storageNodeToFlowNode.ts';
import { convertNodesToStorage } from '../../hooks/convertNodesToStorage.ts';

const ALICE = { id: 2, username: 'alice', role: 'user' } as UserPublic;

const TEXT_STORAGE: LoadedStorageNode = {
  id: 'n_text1',
  name: '标题',
  type: 'text',
  position: { x: 20, y: 30 },
  size: { width: 280, height: 40 },
  expandable: false,
  style: { width: 280, height: 40 },
  parentId: 'g_1',
  creator_id: 2,
  creator_username: 'alice',
  textFontFamily: 'kaiti',
  textFontSize: 32,
  textColor: '#dc2626',
} as LoadedStorageNode;

const OTHER_STORAGE: LoadedStorageNode = {
  id: 'n_other',
  name: '别的节点',
  type: 'process',
  position: { x: 1, y: 2 },
  size: { width: 120, height: 60 },
  expandable: true,
  style: { width: 120, height: 60 },
  creator_id: 2,
} as LoadedStorageNode;

function loaded(): Node<FlowNodeData>[] {
  return [TEXT_STORAGE, OTHER_STORAGE].map((n) =>
    storageNodeToFlowNode(n, { user: ALICE, canvasWritable: true, readOnly: false }),
  );
}

describe('applyTextResize', () => {
  it('canEdit=true：目标节点 style.width/height 更新，其余字段与其他节点不变', () => {
    const nodes = loaded();
    const out = applyTextResize(nodes, 'n_text1', 400, 90, ALICE, true);
    const t = out.find((n) => n.id === 'n_text1')!;
    assert.equal(t.style?.width, 400);
    assert.equal(t.style?.height, 90);
    const before = nodes.find((n) => n.id === 'n_text1')!;
    assert.deepEqual(t.position, before.position);
    assert.equal(t.parentId, before.parentId);
    assert.equal(t.type, 'text');
    assert.strictEqual(t.data, before.data, 'data 引用不变');
    // 其他节点原样（同一引用）
    assert.strictEqual(out.find((n) => n.id === 'n_other'), nodes.find((n) => n.id === 'n_other'));
    // 不改入参
    assert.equal(before.style?.width, 280);
  });

  it('style 里的其他键保留', () => {
    const nodes = loaded();
    nodes[0] = { ...nodes[0], style: { ...nodes[0].style, color: 'red' } };
    const out = applyTextResize(nodes, 'n_text1', 300, 50, ALICE, true);
    assert.equal(out[0].style?.color, 'red');
    assert.equal(out[0].style?.width, 300);
  });

  it('canEdit=false：原样返回（同一数组引用），不改任何节点', () => {
    const nodes = loaded();
    const out = applyTextResize(nodes, 'n_text1', 400, 90, ALICE, false);
    assert.strictEqual(out, nodes);
    assert.equal(out[0].style?.width, 280);
  });

  it('回写前权限变化、过期控制柄、超限尺寸均不修改节点', () => {
    const nodes = loaded();
    for (const changed of [{ creator_id: 99, __canEdit: true }, { readOnly: true }, { __canEdit: false }]) {
      const latest = [{ ...nodes[0], data: { ...nodes[0].data, ...changed } }];
      assert.strictEqual(applyTextResize(latest, 'n_text1', 400, 90, ALICE, true), latest);
    }
    assert.strictEqual(applyTextResize(nodes, 'n_text1', 400, 90, null, true), nodes);
    assert.strictEqual(applyTextResize(nodes, 'n_text1', 10001, 90, ALICE, true), nodes);
    const replaced = [{ ...nodes[0], type: 'custom' }];
    assert.strictEqual(applyTextResize(replaced, 'n_text1', 400, 90, ALICE, true), replaced);
  });

  it('管理员修改他人、操作者修改本地新建、等于尺寸上限均放行', () => {
    const [original] = loaded();
    const other = { ...original, data: { ...original.data, creator_id: 99, __canEdit: undefined } };
    const admin = { ...ALICE, role: 'admin' } as UserPublic;
    const local = { ...other, data: { ...other.data, __localNew: true } };
    assert.equal(applyTextResize([other], other.id, 500, 90, admin, true)[0].style?.width, 500);
    assert.equal(applyTextResize([local], local.id, 500, 90, ALICE, true)[0].style?.width, 500);
    const [max] = applyTextResize([original], original.id, 10000, 10000, ALICE, true);
    assert.equal(max.style?.width, 10000);
    assert.equal(max.style?.height, 10000);
  });

  it('目标不存在 / 非法宽高 → 原样返回', () => {
    const nodes = loaded();
    assert.strictEqual(applyTextResize(nodes, 'nope', 400, 90, ALICE, true), nodes);
    assert.strictEqual(applyTextResize(nodes, 'n_text1', NaN, 90, ALICE, true), nodes);
    assert.strictEqual(applyTextResize(nodes, 'n_text1', 400, -1, ALICE, true), nodes);
    assert.strictEqual(applyTextResize(nodes, 'n_text1', Infinity, 90, ALICE, true), nodes);
  });

  it('串联保存转换：改尺寸后 convertNodesToStorage 输出的 size 是新值（刷新不回旧尺寸）', () => {
    const resized = applyTextResize(loaded(), 'n_text1', 400, 90, ALICE, true);
    const out = convertNodesToStorage(resized);
    const t = out.find((n) => n.id === 'n_text1')!;
    assert.deepEqual(t.size, { width: 400, height: 90 });
    assert.equal((t.style as { width?: number }).width, 400);
    // 对照：不经 applyTextResize，只有 measured 变化时 size 仍是旧值（这正是修复前的缺陷）
    const onlyMeasured = loaded().map((n) =>
      n.id === 'n_text1' ? ({ ...n, measured: { width: 400, height: 90 } } as Node<FlowNodeData>) : n,
    );
    const stale = convertNodesToStorage(onlyMeasured).find((n) => n.id === 'n_text1')!;
    assert.deepEqual(stale.size, { width: 280, height: 40 });
  });
});
