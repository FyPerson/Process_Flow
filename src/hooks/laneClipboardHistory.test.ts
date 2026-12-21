import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Node } from '@xyflow/react';
import type { FlowNodeData } from '../types/flow.ts';
import type { UserPublic } from '../auth/api.ts';
import { preparePaste } from './useFlowClipboard.ts';
import { restoreHistoryNodes, useFlowHistory } from './useFlowHistory.ts';

type FlowNode = Node<FlowNodeData>;
const author: UserPublic = { id: 1, role: 'user', username: 'a', nickname: '甲' };
const other: UserPublic = { ...author, id: 2 };
const admin: UserPublic = { ...other, role: 'admin' };

function lane(name = '签约'): FlowNode {
  return {
    id: 'original', type: 'lane', position: { x: 110, y: 50 },
    width: 328, height: 522, style: { background: '#f8fafc' },
    selected: true, draggable: false,
    data: {
      id: 'original', type: 'lane', name, expandable: false,
      creator_id: author.id, creator_username: author.username,
      __localNew: false, __canEdit: false, readOnly: true,
    },
  };
}

function checkAccess(node: FlowNode, canEdit: boolean, readOnly = false) {
  assert.equal(node.data.__canEdit, canEdit);
  assert.equal(node.data.readOnly, readOnly);
  assert.equal(node.draggable, canEdit);
  assert.equal(node.dragHandle, '.lane-node__title');
  assert.equal(node.zIndex, -2000);
  assert.equal(node.focusable, false);
  assert.equal(node.connectable, false);
}

describe('粘贴泳道', () => {
  it('复制他人的只读泳道，新副本属于当前用户可编辑的本地新增，原件仍只读', () => {
    const original = lane();
    const before = structuredClone(original);
    const paste = preparePaste([original], other, true)!;
    const [source, copy] = paste.apply([original]);
    assert.deepEqual(original, before);
    assert.equal(source.selected, false);
    assert.equal(source.draggable, false);
    assert.equal(source.data.creator_id, author.id);
    assert.match(copy.id, /^n_[A-Za-z0-9_-]{10}$/);
    assert.equal(copy.id, paste.firstId);
    assert.equal(copy.data.id, copy.id);
    assert.equal(copy.selected, true);
    assert.equal(copy.data.name, '签约_1');
    assert.equal(copy.data.__localNew, true);
    assert.equal(Object.hasOwn(copy.data, 'creator_id'), false);
    assert.equal(Object.hasOwn(copy.data, 'creator_username'), false);
    assert.deepEqual(copy.position, { x: 140, y: 80 });
    assert.deepEqual(copy.style, original.style);
    assert.deepEqual([copy.width, copy.height], [328, 522]);
    checkAccess(copy, true);
  });

  it('同一轮 React 更新重放不换 ID，不同轮次使用新 ID，名称按最新节点去重', () => {
    const original = lane();
    const first = preparePaste([original], author, true)!;
    const second = preparePaste([original], author, true)!;
    assert.notEqual(first.firstId, second.firstId);
    const current = first.apply([original]);
    assert.deepEqual(first.apply([original]), current);
    const updated = second.apply(current);
    assert.equal(updated[2].data.name, '签约_2');
    assert.equal(updated[2].id, second.firstId);
    assert.deepEqual(updated.filter(n => n.selected).map(n => n.id), [second.firstId]);
  });

  it('重名后缀不会使泳道名超出 200 字，也不截断代理对', () => {
    const source = lane('甲'.repeat(197) + '😀乙');
    const [first, second] = preparePaste([source], author, true)!.apply([source]);
    assert.equal(first.data.name.length, 200);
    assert.equal(second.data.name, '甲'.repeat(197) + '_1');
  });

  it('导入泳道的附加关联只保留本次一并复制的节点，并映射到新 ID', () => {
    const source = lane();
    source.data.__laneExtras = {
      relatedNodeIds: ['step', 'outside'], description: '历史说明', style: { borderWidth: 1 },
    };
    const step: FlowNode = {
      id: 'step', type: 'custom', position: { x: 10, y: 10 },
      data: { id: 'step', type: 'process', name: '步骤', expandable: true, relatedNodeIds: [source.id] },
    };
    const before = structuredClone(source);
    const [copy, newStep] = preparePaste([source, step], author, true)!.apply([]);
    assert.deepEqual(copy.data.__laneExtras, {
      relatedNodeIds: [newStep.id], description: '历史说明', style: { borderWidth: 1 },
    });
    assert.deepEqual(newStep.data.relatedNodeIds, [copy.id]);
    const [alone] = preparePaste([source], author, true)!.apply([]);
    assert.deepEqual(alone.data.__laneExtras, { description: '历史说明', style: { borderWidth: 1 } });
    assert.deepEqual(source, before);
  });

  for (const type of ['text', 'custom'] as const) {
    it(`复制他人的 ${type} 到可写画布后，副本可拖动和编辑，半组坐标仍按原偏移规则处理`, () => {
      const source: FlowNode = {
        id: 'old', type, parentId: 'outside', extent: 'parent',
        position: { x: 10, y: 25 }, draggable: false,
        data: {
          id: 'old', name: '原件', type: type === 'text' ? 'text' : 'process', expandable: type === 'custom',
          creator_id: author.id, readOnly: true, __canEdit: false, __localNew: false,
        },
      };
      const [copy] = preparePaste([source], other, true)!.apply([]);
      assert.equal(copy.data.creator_id, undefined);
      assert.equal(copy.data.__localNew, true);
      assert.equal(copy.data.readOnly, false);
      assert.equal(copy.data.__canEdit, true);
      assert.equal(copy.draggable, true);
      assert.equal(copy.parentId, undefined);
      assert.equal(copy.extent, undefined);
      assert.deepEqual(copy.position, { x: 40, y: 55 });
      assert.equal(source.data.__canEdit, false);
      assert.equal(source.draggable, false);
    });
  }

  it('游客、只读画布、空剪贴板不发起粘贴', () => {
    assert.equal(preparePaste([lane()], null, true), null);
    assert.equal(preparePaste([lane()], author, false), null);
    assert.equal(preparePaste([], author, true), null);
  });
});

describe('撤销和重做泳道', () => {
  it('保存过的泳道保留作者和 __localNew=false，按现用户重新推导权限', () => {
    const snapshot = lane();
    const [restored] = restoreHistoryNodes([snapshot], [], author, true);
    assert.equal(restored.data.creator_id, author.id);
    assert.equal(restored.data.creator_username, author.username);
    assert.equal(restored.data.__localNew, false);
    checkAccess(restored, true);
    assert.equal(snapshot.data.__canEdit, false);
    assert.deepEqual(restoreHistoryNodes([snapshot], [], other, true), []);
    checkAccess(restoreHistoryNodes([snapshot], [], admin, true)[0], true);
  });

  it('旧快照没有 __localNew，恢复时不擅自标为新建', () => {
    const snapshot = lane();
    delete snapshot.data.__localNew;
    const [restored] = restoreHistoryNodes([snapshot], [], author, true);
    assert.equal(Object.hasOwn(restored.data, '__localNew'), false);
    checkAccess(restored, true);
  });

  it('无权覆盖的当前泳道不回滚内容，过时的可编辑标志被清除', () => {
    const current = lane('现名');
    current.draggable = true;
    current.data.__canEdit = true;
    const [restored] = restoreHistoryNodes([lane('旧名')], [current], other, true);
    assert.equal(restored.data.name, '现名');
    assert.equal(restored.data.creator_id, author.id);
    checkAccess(restored, false);
    checkAccess(restoreHistoryNodes([], [current], admin, false)[0], false, true);
  });

  it('撤销粘贴时只移除副本，重做仍使用粘贴时的同一个 ID 和 __localNew=true', () => {
    const original = lane();
    const pasted = preparePaste([original], other, true)!.apply([original]);
    const undo = restoreHistoryNodes([original], pasted, other, true);
    assert.deepEqual(undo.map(n => n.id), [original.id]);
    const redo = restoreHistoryNodes(pasted, undo, other, true);
    assert.deepEqual(redo.map(n => n.id), pasted.map(n => n.id));
    assert.equal(redo[1].data.__localNew, true);
    assert.equal(redo[1].data.creator_id, undefined);
    checkAccess(redo[0], false);
    checkAccess(redo[1], true);
  });
});

// 用 React 自带的静态渲染器取得真实 hook，直接调用历史操作，不启动浏览器或服务。
function makeHistory() {
  type History = ReturnType<typeof useFlowHistory>;
  const captured: History[] = [];
  function Probe({ receive }: { receive: (value: History) => void }) {
    receive(useFlowHistory());
    return null;
  }
  renderToStaticMarkup(createElement(Probe, { receive: (value: History) => captured.push(value) }));
  assert.equal(captured.length, 1);
  return captured[0];
}

describe('撤销后的连续操作', () => {
  for (const source of ['explicit', 'paste'] as const) {
    it(`回放窗口内的 ${source} 操作仍入栈，重做不能覆盖新的分支`, () => {
      const h = makeHistory();
      let nodes: FlowNode[] = [];
      const setNodes = (next: FlowNode[]) => { nodes = next; };
      const undo = () => h.undo(setNodes, () => {}, nodes, [], author, true);
      const redo = () => h.redo(setNodes, () => {}, nodes, [], author, true);
      h.initHistory(nodes, []);
      nodes = [lane('旧操作')];
      h.saveHistory(nodes, []);
      undo();
      assert.equal(nodes.length, 0);
      assert.equal(h.isUndoRedoRef.current, true);
      nodes = preparePaste([lane('新操作')], author, true)!.apply(nodes);
      const id = nodes[0].id;
      h.saveHistory(nodes, [], source);
      redo();
      assert.equal(nodes[0].id, id);
      undo();
      assert.equal(nodes.length, 0);
      redo();
      assert.equal(nodes[0].id, id);
    });
  }

  it('回放期间未标来源的自动变化不覆盖重做分支', () => {
    const h = makeHistory();
    let nodes: FlowNode[] = [lane('可重做')];
    const setNodes = (next: FlowNode[]) => { nodes = next; };
    h.initHistory([], []);
    h.saveHistory(nodes, []);
    h.undo(setNodes, () => {}, nodes, [], author, true);
    h.saveHistory([lane('回放副作用')], []);
    h.redo(setNodes, () => {}, nodes, [], author, true);
    assert.equal(nodes[0].data.name, '可重做');
  });
});
