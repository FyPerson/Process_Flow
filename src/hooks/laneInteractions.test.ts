import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { applyNodeChanges, type Node, type NodeChange } from '@xyflow/react';
import type { FlowNodeData } from '../types/flow.ts';
import type { UserPublic } from '../auth/api.ts';
import { filterNodeChangesByPermission } from '../auth/canEditNode.ts';
import { clearBoxSelectedLanes, hasCommittedEdit, renderOrder, updateLane } from './laneInteractions.ts';

const author: UserPublic = { id: 1, role: 'user', nickname: '甲', username: 'a' };
const other: UserPublic = { ...author, id: 2 };
type FlowNode = Node<FlowNodeData>;

function fixture(): FlowNode[] {
  return [{
    id: 'lane1', type: 'lane', position: { x: 0, y: 0 }, selected: false,
    style: { background: '#f8fafc', width: 320, height: 800 },
    data: { id: 'lane1', name: '线索', type: 'lane', expandable: false, creator_id: author.id, __canEdit: true },
  }, {
    id: 'step', type: 'custom', position: { x: 100, y: 100 },
    data: { id: 'step', name: '登记', type: 'process', expandable: true, creator_id: author.id },
  }];
}

describe('泳道框选与渲染', () => {
  it('显式取消泳道选中，产生新引用以刷新 React Flow 的内部选中状态，保留框中的普通节点', () => {
    const nodes = fixture();
    const select: NodeChange<FlowNode>[] = nodes.map(({ id }) => ({ id, type: 'select', selected: true }));
    const result = applyNodeChanges(clearBoxSelectedLanes(select, nodes), nodes);
    assert.notEqual(result[0], nodes[0]);
    assert.equal(result[0].selected, false);
    assert.deepEqual(result.filter((node) => node.selected).map((node) => node.id), ['step']);
    // 点标题不进框选处理。
    assert.equal(applyNodeChanges([select[0]], nodes)[0].selected, true);
  });

  it('先点标题再框选空白，保留取消事件及其它变化', () => {
    const nodes = fixture();
    nodes[0].selected = true;
    const changes: NodeChange<FlowNode>[] = [
      { id: 'lane1', type: 'select', selected: false },
      { id: 'step', type: 'position', position: { x: 5, y: 9 } },
    ];
    const result = applyNodeChanges(clearBoxSelectedLanes(changes, nodes), nodes);
    assert.ok(!result.some((node) => node.selected));
    assert.deepEqual(result[1].position, { x: 5, y: 9 });
  });

  it('泳道在分组之前，组内外普通节点保持相对顺序', () => {
    const [lane, step] = fixture();
    const nodes = [step, { ...step, id: 'child', parentId: 'g' }, { ...step, id: 'g', type: 'group' }, lane];
    assert.deepEqual(nodes.sort((a, b) => renderOrder(a) - renderOrder(b)).map((n) => n.id),
      ['lane1', 'g', 'step', 'child']);
  });
});

describe('泳道编辑与权限', () => {
  it('作者改名及换底色仅修改目标字段，忽略派生样式、作者等额外字段', () => {
    const nodes = fixture();
    const result = updateLane(nodes, 'lane1', { name: '签约', creator_id: 2, __localNew: true },
      { background: '#def', pointerEvents: 'all', width: 500 }, author, true);
    assert.deepEqual(result[0].data, { ...nodes[0].data, name: '签约' });
    assert.deepEqual(result[0].style, { ...nodes[0].style, background: '#def' });
    assert.equal(result[1], nodes[1]);
  });

  it('使用最新权限，无视过期的 __canEdit，非作者、游客、只读都不写', () => {
    const nodes = fixture();
    const rename = (user: UserPublic | null, writable = true) =>
      updateLane(nodes, 'lane1', { name: '改名' }, { background: '#def' }, user, writable);
    assert.equal(rename(other), nodes);
    assert.equal(rename(null), nodes);
    assert.equal(rename(author, false), nodes);
    assert.equal(rename({ ...other, role: 'admin' })[0].data.name, '改名');
    nodes[0].data = { ...nodes[0].data, creator_id: undefined, __localNew: true };
    assert.equal(rename(author)[0].data.name, '改名');
  });

  it('节点丢失、类型改变、名称超限、值未变均不产生新历史', () => {
    const nodes = fixture();
    const rename = (id: string, name: string) => updateLane(nodes, id, { name }, undefined, author, true);
    assert.equal(rename('missing', '签约'), nodes);
    assert.equal(rename('step', '签约'), nodes);
    assert.equal(rename('lane1', '长'.repeat(201)), nodes);
    assert.equal(rename('lane1', '线索'), nodes);
    assert.equal(rename('lane1', '长'.repeat(200))[0].data.name.length, 200);
  });

  it('通过原权限过滤和 React Flow 写入实际尺寸，泳道内节点不跟随移动，无权限时拦截', () => {
    const nodes = fixture();
    const resize: NodeChange<FlowNode>[] = [
      { type: 'position', id: 'lane1', position: { x: 10, y: 10 } },
      { type: 'dimensions', id: 'lane1', resizing: true, setAttributes: true, dimensions: { width: 310, height: 790 } },
      { type: 'dimensions', id: 'lane1', resizing: false, dimensions: { width: 310, height: 790 } },
    ];
    const result = applyNodeChanges(filterNodeChangesByPermission(resize, nodes, author, true), nodes);
    assert.equal(result[0].width, 310);
    assert.equal(result[0].height, 790);
    assert.equal(result[0].resizing, false);
    assert.equal(hasCommittedEdit(nodes, result, 'lane1'), true, '同批开始、结束也要记录');
    const moving = applyNodeChanges(resize.slice(0, 2), nodes);
    assert.equal(hasCommittedEdit(nodes, moving, 'lane1'), false);
    assert.equal(hasCommittedEdit(moving, result, 'lane1'), true);
    assert.equal(hasCommittedEdit(result, applyNodeChanges(resize.slice(-1), result), 'lane1'), false);
    assert.deepEqual(result[0].position, { x: 10, y: 10 });
    assert.equal(result[1], nodes[1]);
    assert.deepEqual(filterNodeChangesByPermission(resize, nodes, other, true), []);
    assert.deepEqual(filterNodeChangesByPermission(resize, nodes, author, false), []);
  });
});

it('泳道改色拒绝异常值；显式恢复默认时不会复用原图底色', () => {
  const nodes = fixture();
  for (const background of ['', 'url(invalid)', '#abcde', '#ff00zz']) {
    assert.equal(updateLane(nodes, 'lane1', {}, { background }, author, true), nodes);
  }
  const changed = updateLane(nodes, 'lane1', {}, { background: '#fff' }, author, true);
  const reset = updateLane(changed, 'lane1', {}, { background: undefined }, author, true);
  assert.equal(reset[0].style?.background, '#f8fafc');
});
