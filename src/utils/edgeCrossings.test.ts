import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Edge, Node } from '@xyflow/react';
import type { FlowNodeData } from '../types/flow';
import { detectEdgeCrossings, intersectSegments2D } from './edgeCrossings.ts';

function makeNode(
  id: string,
  x: number,
  y: number,
  w = 120,
  h = 60,
  extra: Partial<Node<FlowNodeData>> = {},
): Node<FlowNodeData> {
  return {
    id,
    type: 'custom',
    position: { x, y },
    width: w,
    height: h,
    data: {
      id,
      name: id,
      type: 'process',
      expandable: false,
    },
    ...extra,
  };
}

function makeEdge(
  id: string,
  source: string,
  target: string,
  sourceHandle?: string,
  targetHandle?: string,
  offset = 0,
): Edge {
  return {
    id,
    source,
    target,
    sourceHandle,
    targetHandle,
    data: offset ? { offset } : {},
  };
}

describe('intersectSegments2D 一般二维线段求交（闭环 S0 复审 R1）', () => {
  it('短斜线与水平线、垂直线、另一条斜线均能正确求交', () => {
    const diag = { x1: 0, y1: 0, x2: 20, y2: 20 };
    assert.equal(intersectSegments2D(diag, { x1: 0, y1: 10, x2: 20, y2: 10 }).kind, 'point');
    assert.equal(intersectSegments2D(diag, { x1: 10, y1: 0, x2: 10, y2: 20 }).kind, 'point');
    assert.equal(intersectSegments2D(diag, { x1: 0, y1: 20, x2: 20, y2: 0 }).kind, 'point');
    assert.equal(intersectSegments2D(diag, { x1: 0, y1: 25, x2: 20, y2: 25 }).kind, 'none');
  });

  it('共线重叠斜线正确返回 collinear_overlap', () => {
    const res = intersectSegments2D(
      { x1: 0, y1: 0, x2: 20, y2: 20 },
      { x1: 5, y1: 5, x2: 25, y2: 25 },
    );
    assert.equal(res.kind, 'collinear_overlap');
  });
});

describe('detectEdgeCrossings 交叉检测核心规则（R1/R4/R5）', () => {
  it('无交叉网格返回 0 处交叉边对', () => {
    const nodes = [
      makeNode('a', 0, 0),
      makeNode('b', 0, 140),
      makeNode('c', 260, 0),
      makeNode('d', 260, 140),
    ];
    const edges = [
      makeEdge('e1', 'a', 'b', 'bottom', 'top-target'),
      makeEdge('e2', 'c', 'd', 'bottom', 'top-target'),
    ];
    const res = detectEdgeCrossings(nodes, edges);
    assert.equal(res.crossingPairCount, 0);
    assert.equal(res.crossingEdgeIds.size, 0);
  });

  it('十字交叉准确检出成对边 ID', () => {
    const nodes = [
      makeNode('topN', 200, 0),
      makeNode('botN', 200, 260),
      makeNode('leftN', 0, 130),
      makeNode('rightN', 400, 130),
    ];
    const edges = [
      makeEdge('ev', 'topN', 'botN', 'bottom', 'top-target'),
      makeEdge('eh', 'leftN', 'rightN', 'right', 'left-target'),
    ];
    const res = detectEdgeCrossings(nodes, edges);
    assert.equal(res.crossingPairCount, 1);
    assert.ok(res.crossingEdgeIds.has('ev'));
    assert.ok(res.crossingEdgeIds.has('eh'));
  });

  it('distance < 30 的两条交叉短斜线正确报交叉（S0 复审 R1）', () => {
    const nodes = [
      makeNode('n1', 0, 0, 20, 20),
      makeNode('n2', 24, 18, 20, 20),
      makeNode('n3', 0, 24, 20, 20),
      makeNode('n4', 24, 0, 20, 20),
    ];
    const edges = [
      makeEdge('e1', 'n1', 'n2', 'right', 'left-target'),
      makeEdge('e2', 'n3', 'n4', 'right', 'left-target'),
    ];
    const res = detectEdgeCrossings(nodes, edges);
    assert.equal(res.crossingPairCount, 1);
  });

  it('同端点分叉（共享同一 bottom 连接点首段重合）不误报交叉（S0 R5）', () => {
    const nodes = [
      makeNode('src', 200, 0),
      makeNode('dstL', 0, 200),
      makeNode('dstR', 400, 200),
    ];
    const edges = [
      makeEdge('eL', 'src', 'dstL', 'bottom', 'top-target'),
      makeEdge('eR', 'src', 'dstR', 'bottom', 'top-target'),
    ];
    const res = detectEdgeCrossings(nodes, edges);
    assert.equal(res.crossingPairCount, 0);
  });

  it('同节点不同 handle 出发后相交必须报交叉（S0 R5）', () => {
    const nodes = [
      makeNode('src', 200, 0),
      makeNode('dstL', 0, 220),
      makeNode('dstR', 400, 220),
    ];
    const edges = [
      makeEdge('e1', 'src', 'dstR', 'left', 'top-target'),
      makeEdge('e2', 'src', 'dstL', 'right', 'top-target'),
    ];
    const res = detectEdgeCrossings(nodes, edges);
    assert.equal(res.crossingPairCount, 1);
  });

  it('分叉后后续段再次发生十字交叉必须报交叉（S0 R5）', () => {
    const n2 = [
      makeNode('s', 200, 0),
      makeNode('mid', 200, 160),
      makeNode('right', 420, 220),
    ];
    // e1 从 s(bottom) 绕到 x=340 往下进 mid(right-target)，e2 从 s(bottom) 往下到 y=140 往右穿过 x=340 去 right(top-target)
    const eCross = [
      makeEdge('e1', 's', 'mid', 'bottom', 'right-target', 0),
      makeEdge('e2', 's', 'right', 'bottom', 'top-target', 0),
    ];
    const r2 = detectEdgeCrossings(n2, eCross);
    assert.equal(r2.crossingPairCount, 1);
  });

  it('完全重合的同起止双边必须报交叉（S0 R5）', () => {
    const nodes = [makeNode('a', 0, 0), makeNode('b', 0, 200)];
    const edges = [
      makeEdge('e1', 'a', 'b', 'bottom', 'top-target'),
      makeEdge('e2', 'a', 'b', 'bottom', 'top-target'),
    ];
    const res = detectEdgeCrossings(nodes, edges);
    assert.equal(res.crossingPairCount, 1);
  });

  it('兼容历史 "top" handle 与分组子节点绝对坐标钳位（S0 R4）', () => {
    const group: Node<FlowNodeData> = {
      id: 'g1',
      type: 'group',
      position: { x: 200, y: 0 },
      width: 240,
      height: 160,
      data: { id: 'g1', name: 'G1', type: 'group', expandable: false },
    };
    const child = makeNode('c1', 40, 20, 120, 60, { parentId: 'g1', extent: 'parent' });
    const bot = makeNode('bot', 240, 260, 120, 60);
    const left = makeNode('left', 0, 160, 120, 60);
    const right = makeNode('right', 500, 160, 120, 60);

    const edges = [
      makeEdge('ev', 'c1', 'bot', 'bottom', 'top'), // 历史 'top'
      makeEdge('eh', 'left', 'right', 'right', 'left-target'),
    ];
    const res = detectEdgeCrossings([group, child, bot, left, right], edges);
    assert.equal(res.crossingPairCount, 1);
  });

  it('0.5–2px 极短完全重合双边（同向与反向）均告警交叉（S5 R7）', () => {
    // 节点 a 右端 x=120，节点 b 左端 x=121.5（距离 1.5px，保留为有效短直线段）
    const nodes = [makeNode('a', 0, 100, 120, 60), makeNode('b', 121.5, 100, 120, 60)];
    const sameDir = detectEdgeCrossings(nodes, [
      makeEdge('e1', 'a', 'b', 'right', 'left-target'),
      makeEdge('e2', 'a', 'b', 'right', 'left-target'),
    ]);
    assert.equal(sameDir.crossingPairCount, 1);

    const revDir = detectEdgeCrossings(nodes, [
      makeEdge('e1', 'a', 'b', 'right', 'left-target'),
      makeEdge('e2', 'b', 'a', 'left', 'right-target'),
    ]);
    assert.equal(revDir.crossingPairCount, 1);
  });
});
