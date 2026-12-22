import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Node } from '@xyflow/react';
import type { FlowNodeData } from '../../types/flow';
import {
  computeAbsoluteNodeCenter,
  computeCompensatedCenter,
  filterCanvasNodes,
  shouldInterceptQuickSearchShortcut,
} from './quickSearchUtils';

function makeNode(
  id: string,
  partial: Partial<Node<FlowNodeData>> & { data: FlowNodeData & { label?: string } },
): Node<FlowNodeData> {
  return {
    id,
    type: partial.type ?? 'custom',
    position: partial.position ?? { x: 0, y: 0 },
    ...partial,
  };
}

test('filterCanvasNodes: 按名称、描述、类型中文名和父容器名匹配当前 Sheet 节点', () => {
  const group = makeNode('g_1', {
    type: 'group',
    position: { x: 100, y: 50 },
    data: { id: 'g_1', name: '财务审批组', type: 'group', expandable: false },
  });
  const child = makeNode('n_1', {
    type: 'custom',
    parentId: 'g_1',
    position: { x: 20, y: 30 },
    data: {
      id: 'n_1',
      name: '开票复核',
      type: 'decision',
      description: '校验税号与金额',
      expandable: false,
    },
  });
  const lane = makeNode('l_1', {
    type: 'lane',
    position: { x: 0, y: 0 },
    data: { id: 'l_1', name: '法务泳道', label: '合规审查专区', type: 'lane', expandable: false },
  });

  const nodes = [group, child, lane];
  assert.equal(filterCanvasNodes(nodes, '').length, 3);
  assert.deepEqual(
    filterCanvasNodes(nodes, '税号').map((i) => i.id),
    ['n_1'],
  );
  assert.deepEqual(
    filterCanvasNodes(nodes, '判断').map((i) => i.id),
    ['n_1'],
  );
  assert.deepEqual(
    filterCanvasNodes(nodes, '财务审批组').map((i) => i.id),
    ['g_1', 'n_1'],
  );
  assert.deepEqual(
    filterCanvasNodes(nodes, '泳道').map((i) => i.id),
    ['l_1'],
  );
  // R5：同时存在不同 name 与 label 时，两者均可检索命中
  assert.deepEqual(
    filterCanvasNodes(nodes, '合规审查').map((i) => i.id),
    ['l_1'],
  );
});

test('computeAbsoluteNodeCenter: 递归累加多层 parentId 偏移且防循环引用', () => {
  const outer = makeNode('g_outer', {
    type: 'group',
    position: { x: 100, y: 200 },
    style: { width: 400, height: 300 },
    data: { id: 'g_outer', name: '外层', type: 'group', expandable: false },
  });
  const inner = makeNode('n_inner', {
    type: 'custom',
    parentId: 'g_outer',
    position: { x: 40, y: 60 },
    measured: { width: 120, height: 80 },
    data: { id: 'n_inner', name: '内层节点', type: 'process', expandable: false },
  });
  assert.deepEqual(computeAbsoluteNodeCenter(inner, [outer, inner]), {
    x: 100 + 40 + 60,
    y: 200 + 60 + 40,
  });

  // 循环 parentId 防护
  const cycA = makeNode('a', {
    parentId: 'b',
    position: { x: 10, y: 20 },
    measured: { width: 100, height: 40 },
    data: { id: 'a', name: 'A', type: 'process', expandable: false },
  });
  const cycB = makeNode('b', {
    parentId: 'a',
    position: { x: 30, y: 40 },
    measured: { width: 100, height: 40 },
    data: { id: 'b', name: 'B', type: 'process', expandable: false },
  });
  assert.deepEqual(computeAbsoluteNodeCenter(cycA, [cycA, cycB]), {
    x: 10 + 30 + 50,
    y: 20 + 40 + 20,
  });
});

test('R5: computeCompensatedCenter 在详情面板打开时正确左移视觉中心（cx = x + panelWidth/2/zoom）', () => {
  const noPanel = computeCompensatedCenter({
    nodeCenter: { x: 1000, y: 500 },
    targetZoom: 1,
    panelVisible: false,
    panelWidth: 480,
  });
  assert.deepEqual(noPanel, { x: 1000, y: 500 });

  const withPanelAt1x = computeCompensatedCenter({
    nodeCenter: { x: 1000, y: 500 },
    targetZoom: 1,
    panelVisible: true,
    panelWidth: 480,
  });
  // setCenter(1240, 500, zoom=1) 在 1280 宽画布上把 flowX=1000 放到 screenX=640+(1000-1240)=400，恰好为 [0,800] 中心
  assert.deepEqual(withPanelAt1x, { x: 1240, y: 500 });

  const withPanelAtHalfZoom = computeCompensatedCenter({
    nodeCenter: { x: 1000, y: 500 },
    targetZoom: 0.5,
    panelVisible: true,
    panelWidth: 360,
  });
  assert.deepEqual(withPanelAtHalfZoom, { x: 1360, y: 500 });

  // R1：showPanel=true 但此前未选中节点时，按选中后预计可见态计算补偿，避免右偏 240px
  const showPanelFirstSelect = computeCompensatedCenter({
    nodeCenter: { x: 800, y: 400 },
    targetZoom: 1,
    panelVisible: true,
    panelWidth: 480,
  });
  assert.deepEqual(showPanelFirstSelect, { x: 1040, y: 400 });
});

test('R2: shouldInterceptQuickSearchShortcut 严格排除弹窗、输入控件、IME 与已阻止事件', () => {
  const base = {
    ctrlKey: true,
    metaKey: false,
    altKey: false,
    key: 'f',
    defaultPrevented: false,
    isComposing: false,
    hasOpenModal: false,
    isInOtherEditableTarget: false,
  };
  assert.equal(shouldInterceptQuickSearchShortcut(base), true);
  assert.equal(shouldInterceptQuickSearchShortcut({ ...base, ctrlKey: false, metaKey: true, key: 'F' }), true);
  assert.equal(shouldInterceptQuickSearchShortcut({ ...base, hasOpenModal: true }), false);
  assert.equal(shouldInterceptQuickSearchShortcut({ ...base, isInOtherEditableTarget: true }), false);
  assert.equal(shouldInterceptQuickSearchShortcut({ ...base, isComposing: true }), false);
  assert.equal(shouldInterceptQuickSearchShortcut({ ...base, defaultPrevented: true }), false);
  assert.equal(shouldInterceptQuickSearchShortcut({ ...base, altKey: true }), false);
  assert.equal(shouldInterceptQuickSearchShortcut({ ...base, key: 'g' }), false);
});
