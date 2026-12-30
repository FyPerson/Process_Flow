import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyEraseTargets,
  claimPendingSlashOnDown,
  computeEraseTargets,
  discardPendingSlash,
  flushPendingSlash,
  handlePendingSlashTimeout,
  isValidNodeSlash,
  recognizeMultiStrokeShape,
  recognizeStroke,
  resampleStroke,
  resampleStrokeSafe,
} from './sketchRecognizer.ts';
import type { SketchEdge, SketchNode, SketchPoint } from '../types/sketch.ts';

function linePoints(x1: number, y1: number, x2: number, y2: number, steps = 20): SketchPoint[] {
  const pts: SketchPoint[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    pts.push({ x: x1 + (x2 - x1) * t, y: y1 + (y2 - y1) * t });
  }
  return pts;
}

function makeNode(
  id: string,
  x: number,
  y: number,
  width = 180,
  height = 68,
  type: SketchNode['type'] = 'process',
  subType?: SketchNode['subType'],
): SketchNode {
  return { id, type, subType, x, y, width, height, label: id, inkStrokes: [] };
}

function makeRectStroke(x: number, y: number, w: number, h: number, gap = 0): SketchPoint[] {
  return [
    ...linePoints(x, y, x + w, y, 10),
    ...linePoints(x + w, y, x + w, y + h, 8).slice(1),
    ...linePoints(x + w, y + h, x, y + h, 10).slice(1),
    ...linePoints(x, y + h, x, y + gap, 8).slice(1),
  ];
}

function makeDiamondStroke(cx: number, cy: number, rx: number, ry: number): SketchPoint[] {
  return [
    ...linePoints(cx, cy - ry, cx + rx, cy, 8),
    ...linePoints(cx + rx, cy, cx, cy + ry, 8).slice(1),
    ...linePoints(cx, cy + ry, cx - rx, cy, 8).slice(1),
    ...linePoints(cx - rx, cy, cx, cy - ry, 8).slice(1),
  ];
}

function makeEllipseStroke(cx: number, cy: number, rx: number, ry: number, steps = 48): SketchPoint[] {
  const pts: SketchPoint[] = [];
  for (let i = 0; i <= steps; i++) {
    const a = (i / steps) * Math.PI * 2;
    pts.push({ x: cx + Math.cos(a) * rx, y: cy + Math.sin(a) * ry });
  }
  return pts;
}

describe('sketchRecognizer — 框内保护、对角画叉、时钟仲裁与反例矩阵', () => {
  it('1. 反例 1a/1b：180×68 框内写大交叉 (20,4)→(160,64) + (20,64)→(160,4) 与框内 4 折返均归 node_ink 绝不删框', () => {
    const node = makeNode('n_step1', 0, 0, 180, 68);
    const r1 = recognizeStroke({
      rawPoints: linePoints(20, 4, 160, 64),
      nodes: [node],
      edges: [],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 0,
      strokeUpAtMs: 100,
    });
    assert.equal(r1.kind, 'node_ink');
    assert.equal(r1.nodeId, 'n_step1');

    const r2 = recognizeStroke({
      rawPoints: linePoints(20, 64, 160, 4),
      nodes: [node],
      edges: [],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 200,
      strokeUpAtMs: 300,
    });
    assert.equal(r2.kind, 'node_ink');
    assert.equal(r2.nodeId, 'n_step1');

    // 框内连续 4 折返手写草字
    const scribbleInside = [
      ...linePoints(15, 15, 160, 18, 8),
      ...linePoints(160, 18, 20, 34, 8).slice(1),
      ...linePoints(20, 34, 155, 44, 8).slice(1),
      ...linePoints(155, 44, 25, 58, 8).slice(1),
      ...linePoints(25, 58, 150, 60, 8).slice(1),
    ];
    const r3 = recognizeStroke({
      rawPoints: scribbleInside,
      nodes: [node],
      edges: [],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 400,
      strokeUpAtMs: 550,
    });
    assert.equal(r3.kind, 'node_ink');
  });

  it('2. 反例 1b：普通三段 Z 字（仅 2 次折返）不触发涂抹删除', () => {
    const node = makeNode('n_step1', 100, 100, 180, 68);
    const zStroke = [
      ...linePoints(70, 90, 310, 90, 10),
      ...linePoints(310, 90, 70, 180, 10).slice(1),
      ...linePoints(70, 180, 310, 180, 10).slice(1),
    ];
    const r = recognizeStroke({
      rawPoints: zStroke,
      nodes: [node],
      edges: [],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 0,
      strokeUpAtMs: 120,
    });
    assert.notEqual(r.kind, 'delete_node');
  });

  it('3. 反例 1c（Codex 二审 R2 重叠节点）：底层 B 内写字越出顶层 A 两侧时，Priority 1 保护 B 并冲刷首笔，绝不删 A', () => {
    // 底层 B 在前，顶层 A 在后（数组索引更大为顶层）
    const nodeB = makeNode('n_B', -30, -24, 240, 116); // [-30, 210] × [-24, 92]
    const nodeA = makeNode('n_A', 0, 0, 180, 68);      // [0, 180] × [0, 68]
    const nodes = [nodeB, nodeA];

    // 首笔 (-60,-26)→(240,94) 穿过二者中心，挂起顶层 A
    const r1 = recognizeStroke({
      rawPoints: linePoints(-60, -26, 240, 94),
      nodes,
      edges: [],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 0,
      strokeUpAtMs: 100,
    });
    assert.equal(r1.kind, 'pending_slash');
    assert.equal(r1.pending.targetId, 'n_A');

    // 次笔 (-15,78)→(195,-10) 完全位于 B 内部，却越出 A 两侧
    const claimed = claimPendingSlashOnDown(r1.pending, 300).pending;
    const r2 = recognizeStroke({
      rawPoints: linePoints(-15, 78, 195, -10),
      nodes,
      edges: [],
      zoom: 1,
      pendingSlash: claimed,
      strokeDownAtMs: 300,
      strokeUpAtMs: 420,
    });
    assert.equal(r2.kind, 'node_ink');
    assert.equal(r2.nodeId, 'n_B');
    assert.ok(r2.flushedStroke !== null, '挂起首笔应同步冲刷为 free_stroke');
  });

  it('4. Claude R3：160×58 / 180×68 / 300×80 三种尺寸对角破框画叉均稳定删节点，纯水平线不触发', () => {
    const cases: Array<[string, number, number]> = [
      ['n_term', 160, 58],
      ['n_proc', 180, 68],
      ['n_wide', 300, 80],
    ];
    for (const [id, w, h] of cases) {
      const node = makeNode(id, 100, 100, w, h);
      // 沿对角线双向越界 20px
      const s1 = linePoints(100 - 20, 100 - 20 * (h / w), 100 + w + 20, 100 + h + 20 * (h / w));
      const s2 = linePoints(100 - 20, 100 + h + 20 * (h / w), 100 + w + 20, 100 - 20 * (h / w));
      const r1 = recognizeStroke({
        rawPoints: s1,
        nodes: [node],
        edges: [],
        zoom: 1,
        pendingSlash: null,
        strokeDownAtMs: 0,
        strokeUpAtMs: 100,
      });
      assert.equal(r1.kind, 'pending_slash', `${w}×${h} 首笔应挂起`);
      const claimed = claimPendingSlashOnDown(r1.pending, 300).pending;
      const r2 = recognizeStroke({
        rawPoints: s2,
        nodes: [node],
        edges: [],
        zoom: 1,
        pendingSlash: claimed,
        strokeDownAtMs: 300,
        strokeUpAtMs: 450,
      });
      assert.equal(r2.kind, 'delete_node', `${w}×${h} 次笔应完成删除`);
      assert.equal(r2.targetId, id);

      // 纯水平线横穿该节点（绝对角 0°）绝不判为斜杠
      const horiz = linePoints(70, 100 + h / 2, 130 + w, 100 + h / 2);
      assert.equal(isValidNodeSlash(horiz, node), null);
    }
  });

  it('5. pendingSlash 统一单调时钟边界：499ms / 500ms 双顺序 / 501ms / 0→450→650ms / 延迟派发 / flush vs discard', () => {
    const node = makeNode('n_1', 100, 100, 180, 68);
    const s1 = linePoints(80, 80, 300, 188);
    const s2 = linePoints(80, 188, 300, 80);

    const pRes = recognizeStroke({
      rawPoints: s1,
      nodes: [node],
      edges: [],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 0,
      strokeUpAtMs: 1000,
    });
    assert.equal(pRes.kind, 'pending_slash');
    const pending = pRes.pending;

    // 499ms 落笔有效
    const c499 = claimPendingSlashOnDown(pending, 1499);
    assert.equal(c499.pending?.claimed, true);
    assert.equal(c499.flushedStroke, null);

    // 500ms 顺序 A：定时器先在 t=1500ms 触发 → 必须重挂（绝不冲刷），随后 pointerdown(1500) 正常接管
    const t500 = handlePendingSlashTimeout(pending, pending.slashId, 1500);
    assert.equal(t500.action, 'reschedule');
    assert.equal(t500.delayMs, 1);
    const c500 = claimPendingSlashOnDown(t500.pending, 1500);
    assert.equal(c500.pending?.claimed, true);

    // 500ms 顺序 B：pointerdown(1500) 先接管，随后 1501ms 定时器回调 → 忽略
    const t501AfterClaim = handlePendingSlashTimeout(c500.pending, pending.slashId, 1501);
    assert.equal(t501AfterClaim.action, 'ignore');

    // 跨截止时间抬笔：0ms up (1000) → 450ms down (1450) → 650ms up (1650) 仍完成删除
    const c450 = claimPendingSlashOnDown(pending, 1450);
    assert.equal(handlePendingSlashTimeout(c450.pending, pending.slashId, 1501).action, 'ignore');
    const r650 = recognizeStroke({
      rawPoints: s2,
      nodes: [node],
      edges: [],
      zoom: 1,
      pendingSlash: c450.pending,
      strokeDownAtMs: 1450,
      strokeUpAtMs: 1650,
    });
    assert.equal(r650.kind, 'delete_node');

    // 501ms 超时：定时器冲刷 & 延迟派发时新笔同步冲刷
    const t501 = handlePendingSlashTimeout(pending, pending.slashId, 1501);
    assert.equal(t501.action, 'flush');
    assert.equal(t501.flushedStroke?.id, pending.stroke.id);

    const rDelayed = recognizeStroke({
      rawPoints: s2,
      nodes: [node],
      edges: [],
      zoom: 1,
      pendingSlash: pending, // 模拟定时器延迟未跑
      strokeDownAtMs: 1520,
      strokeUpAtMs: 1600,
    });
    assert.equal(rDelayed.flushedStroke?.id, pending.stroke.id);
    assert.notEqual(rDelayed.kind, 'delete_node');

    // flush vs discard 语义区分
    assert.equal(flushPendingSlash(pending).flushedStroke?.id, pending.stroke.id);
    assert.equal(discardPendingSlash().flushedStroke, null);
  });

  it('6. 仲裁：A→B 连线途经节点 C 中心不被 C 劫持；同向重复边抑制、反向边允许；水平横穿连线不挂起', () => {
    const a = makeNode('n_A', 0, 0, 180, 68);
    const c = makeNode('n_C', 220, 80, 180, 68);
    const b = makeNode('n_B', 440, 160, 180, 68);
    const nodes = [a, c, b];

    // 从 A 右下斜穿 C 中心到 B 左上
    const rEdge = recognizeStroke({
      rawPoints: linePoints(170, 50, 450, 180),
      nodes,
      edges: [],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 0,
      strokeUpAtMs: 120,
    });
    assert.equal(rEdge.kind, 'add_edge');
    assert.equal(rEdge.sourceId, 'n_A');
    assert.equal(rEdge.targetId, 'n_B');

    const existingEdge: SketchEdge = {
      id: 'e_ab',
      sourceId: 'n_A',
      targetId: 'n_B',
      sourceSide: 'right',
      targetSide: 'left',
    };
    const rDup = recognizeStroke({
      rawPoints: linePoints(170, 50, 450, 180),
      nodes,
      edges: [existingEdge],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 200,
      strokeUpAtMs: 300,
    });
    assert.equal(rDup.kind, 'noop_duplicate_edge');

    const rRev = recognizeStroke({
      rawPoints: linePoints(450, 180, 170, 50),
      nodes,
      edges: [existingEdge],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 400,
      strokeUpAtMs: 500,
    });
    assert.equal(rRev.kind, 'add_edge');
    assert.equal(rRev.sourceId, 'n_B');
    assert.equal(rRev.targetId, 'n_A');

    // 水平笔横穿一条竖直连线：因水平笔不满足 isValidEdgeSlash，绝不挂起
    const topN = makeNode('n_top', 100, 0, 180, 68);
    const botN = makeNode('n_bot', 100, 260, 180, 68);
    const vEdge: SketchEdge = {
      id: 'e_v',
      sourceId: 'n_top',
      targetId: 'n_bot',
      sourceSide: 'bottom',
      targetSide: 'top',
    };
    const rHoriz = recognizeStroke({
      rawPoints: linePoints(130, 160, 250, 160),
      nodes: [topN, botN],
      edges: [vEdge],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 0,
      strokeUpAtMs: 80,
    });
    assert.equal(rHoriz.kind, 'free_stroke');

    // 斜向双笔 × 横穿竖直连线：正常删除该连线
    const rEdgeS1 = recognizeStroke({
      rawPoints: linePoints(155, 130, 225, 195),
      nodes: [topN, botN],
      edges: [vEdge],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 0,
      strokeUpAtMs: 100,
    });
    assert.equal(rEdgeS1.kind, 'pending_slash');
    assert.equal(rEdgeS1.pending.targetKind, 'edge');
    const rEdgeS2 = recognizeStroke({
      rawPoints: linePoints(155, 195, 225, 130),
      nodes: [topN, botN],
      edges: [vEdge],
      zoom: 1,
      pendingSlash: claimPendingSlashOnDown(rEdgeS1.pending, 250).pending,
      strokeDownAtMs: 250,
      strokeUpAtMs: 360,
    });
    assert.equal(rEdgeS2.kind, 'delete_edge');
    assert.equal(rEdgeS2.targetId, 'e_v');
  });

  it('7. 闭合图形分类（带 30px 缺口方框 → process、菱形 → decision、椭圆 → 首枚 start 次枚 end）与跨框反复涂抹删节点', () => {
    const rRect = recognizeStroke({
      rawPoints: makeRectStroke(100, 100, 200, 80, 30),
      nodes: [],
      edges: [],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 0,
      strokeUpAtMs: 200,
    });
    assert.equal(rRect.kind, 'add_node');
    assert.equal(rRect.nodeType, 'process');

    const rDia = recognizeStroke({
      rawPoints: makeDiamondStroke(200, 200, 90, 60),
      nodes: [],
      edges: [],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 0,
      strokeUpAtMs: 200,
    });
    assert.equal(rDia.kind, 'add_node');
    assert.equal(rDia.nodeType, 'decision');

    const rStart = recognizeStroke({
      rawPoints: makeEllipseStroke(200, 200, 80, 34),
      nodes: [],
      edges: [],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 0,
      strokeUpAtMs: 200,
    });
    assert.equal(rStart.kind, 'add_node');
    assert.equal(rStart.nodeType, 'terminator');
    assert.equal(rStart.subType, 'start');

    const existingStart = makeNode('n_start', 0, 0, 160, 58, 'terminator', 'start');
    const rEnd = recognizeStroke({
      rawPoints: makeEllipseStroke(400, 200, 80, 34),
      nodes: [existingStart],
      edges: [],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 0,
      strokeUpAtMs: 200,
    });
    assert.equal(rEnd.kind, 'add_node');
    assert.equal(rEnd.nodeType, 'terminator');
    assert.equal(rEnd.subType, 'end');

    // 跨框反复往返涂抹（4 段折线 = 3 次折返，端点越出框外）→ 删除节点
    const target = makeNode('n_del', 100, 100, 180, 68);
    const scribbleCross = [
      ...linePoints(80, 108, 300, 114, 10),
      ...linePoints(300, 114, 80, 132, 10).slice(1),
      ...linePoints(80, 132, 300, 148, 10).slice(1),
      ...linePoints(300, 148, 80, 164, 10).slice(1),
    ];
    const rDel = recognizeStroke({
      rawPoints: scribbleCross,
      nodes: [target],
      edges: [],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 0,
      strokeUpAtMs: 200,
    });
    assert.equal(rDel.kind, 'delete_node');
    assert.equal(rDel.targetId, 'n_del');
  });

  it('8. 多 zoom 换算（zoom=0.5 缩小时屏幕 22px 吸附热区对应世界 44px 仍稳定连线）', () => {
    const a = makeNode('n_A', 0, 0, 180, 68);
    const b = makeNode('n_B', 400, 0, 180, 68);
    // 起点距 A 右边界 35px 世界距离（zoom=1 时超出 22px 热区，zoom=0.5 时落在 44px 热区内）
    const r = recognizeStroke({
      rawPoints: linePoints(215, 34, 365, 34),
      nodes: [a, b],
      edges: [],
      zoom: 0.5,
      pendingSlash: null,
      strokeDownAtMs: 0,
      strokeUpAtMs: 120,
    });
    assert.equal(r.kind, 'add_edge');
    assert.equal(r.sourceId, 'n_A');
    assert.equal(r.targetId, 'n_B');
  });

  it('9. 相邻 15px 节点 A/B：从底层 A 内部起笔连向顶层 B 或远处 C，不被 B 外扩热区抢占', () => {
    const a = makeNode('n_A', 0, 0, 180, 68);
    const b = makeNode('n_B', 195, 0, 180, 68); // 仅距 A 15px < 22px 热区
    const c = makeNode('n_C', 520, 0, 180, 68);

    const rAB = recognizeStroke({
      rawPoints: linePoints(175, 34, 205, 34),
      nodes: [a, b, c],
      edges: [],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 0,
      strokeUpAtMs: 100,
    });
    assert.equal(rAB.kind, 'add_edge');
    assert.equal(rAB.sourceId, 'n_A');
    assert.equal(rAB.targetId, 'n_B');

    const rAC = recognizeStroke({
      rawPoints: linePoints(175, 34, 540, 34),
      nodes: [a, b, c],
      edges: [],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 200,
      strokeUpAtMs: 320,
    });
    assert.equal(rAC.kind, 'add_edge');
    assert.equal(rAC.sourceId, 'n_A');
    assert.equal(rAC.targetId, 'n_C');
  });

  it('10. 宽胶囊图形（180×60，aspect=3.0）正确识别为 terminator 而非 process', () => {
    // 左半圆心 (130, 130) r=30，右半圆心 (250, 130) r=30，总宽 180 总高 60
    const pts: SketchPoint[] = [];
    for (let i = 0; i <= 12; i++) {
      const a = -Math.PI / 2 + (i / 12) * Math.PI;
      pts.push({ x: 250 + Math.cos(a) * 30, y: 130 + Math.sin(a) * 30 });
    }
    for (let i = 0; i <= 12; i++) {
      const a = Math.PI / 2 + (i / 12) * Math.PI;
      pts.push({ x: 130 + Math.cos(a) * 30, y: 130 + Math.sin(a) * 30 });
    }
    pts.push({ x: pts[0].x, y: pts[0].y });

    const rCap = recognizeStroke({
      rawPoints: pts,
      nodes: [],
      edges: [],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 0,
      strokeUpAtMs: 180,
    });
    assert.equal(rCap.kind, 'add_node');
    assert.equal(rCap.nodeType, 'terminator');
  });

  it('11. Codex R1：超大有限坐标 (2**56, 0)→(2**56+64, 0) 与超长线段不死循环，安全降级 free_stroke', () => {
    const huge = 2 ** 56;
    const rHuge = recognizeStroke({
      rawPoints: [
        { x: huge, y: 0 },
        { x: huge + 64, y: 0 },
      ],
      nodes: [],
      edges: [],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 0,
      strokeUpAtMs: 50,
    });
    assert.equal(rHuge.kind, 'free_stroke');

    const rSuperLong = recognizeStroke({
      rawPoints: [
        { x: 0, y: 0 },
        { x: 1_000_000, y: 0 },
      ],
      nodes: [],
      edges: [],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 0,
      strokeUpAtMs: 50,
    });
    assert.equal(rSuperLong.kind, 'free_stroke');
  });

  it('12. Codex R2：完全位于节点左侧 10px 外扩区内的反复涂抹绝不误删节点', () => {
    const node = makeNode('n_1', 0, 0, 180, 100);
    const outsideScribble = [
      ...linePoints(-3, 10, -3, 90, 8),
      ...linePoints(-3, 90, -10, 10, 8).slice(1),
      ...linePoints(-10, 10, -10, 90, 8).slice(1),
      ...linePoints(-10, 90, -3, 10, 8).slice(1),
    ];
    const r = recognizeStroke({
      rawPoints: outsideScribble,
      nodes: [node],
      edges: [],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 0,
      strokeUpAtMs: 120,
    });
    assert.notEqual(r.kind, 'delete_node');
  });

  it('13. Codex R3：连线首笔挂起后，窗口内从节点 C 划向节点 D 的有效连线穿过旧边，建边 C→D 而非误删旧边', () => {
    const leftN = makeNode('n_left', 0, 0, 180, 68);
    const rightN = makeNode('n_right', 620, 0, 180, 68);
    const nodeC = makeNode('n_C', 210, 100, 180, 68);  // 中心 (300, 134)
    const nodeD = makeNode('n_D', 410, -100, 180, 68); // 中心 (500, -66)
    const existingEdge: SketchEdge = {
      id: 'e_lr',
      sourceId: 'n_left',
      targetId: 'n_right',
      sourceSide: 'right',
      targetSide: 'left',
    };
    const nodes = [leftN, rightN, nodeC, nodeD];

    // 首笔 (370, 4)→(430, 64) 挂起 e_lr
    const r1 = recognizeStroke({
      rawPoints: linePoints(370, 4, 430, 64),
      nodes,
      edges: [existingEdge],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 0,
      strokeUpAtMs: 100,
    });
    assert.equal(r1.kind, 'pending_slash');
    assert.equal(r1.pending.targetId, 'e_lr');

    // 次笔从 C 中心 (300, 134) 划向 D 中心 (500, -66) 穿过 e_lr(400, 34)
    const r2 = recognizeStroke({
      rawPoints: linePoints(300, 134, 500, -66),
      nodes,
      edges: [existingEdge],
      zoom: 1,
      pendingSlash: claimPendingSlashOnDown(r1.pending, 250).pending,
      strokeDownAtMs: 250,
      strokeUpAtMs: 380,
    });
    assert.equal(r2.kind, 'add_edge');
    assert.equal(r2.sourceId, 'n_C');
    assert.equal(r2.targetId, 'n_D');
    assert.ok(r2.flushedStroke !== null, '未完成的旧首笔应同步冲刷');
  });

  it('14. Codex R4：节点内部单点轻点（标点/汉字点画）与同坐标双点一致归属 node_ink', () => {
    const node = makeNode('n_box', 100, 100, 180, 68);
    const rSingle = recognizeStroke({
      rawPoints: [{ x: 150, y: 130 }],
      nodes: [node],
      edges: [],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 0,
      strokeUpAtMs: 20,
    });
    assert.equal(rSingle.kind, 'node_ink');
    assert.equal(rSingle.nodeId, 'n_box');
    assert.deepEqual(rSingle.localStroke.points, [{ x: 50, y: 30 }]);

    const rDoubleSame = recognizeStroke({
      rawPoints: [
        { x: 150, y: 130 },
        { x: 150, y: 130 },
      ],
      nodes: [node],
      edges: [],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 100,
      strokeUpAtMs: 120,
    });
    assert.equal(rDoubleSame.kind, 'node_ink');
    assert.equal(rDoubleSame.nodeId, 'n_box');
  });

  it('15. Codex R5：小尺寸标准圆（r ≈ 20.4，32 边形）识别为 terminator 而非 decision，真实菱形仍识别为 decision', () => {
    const r = 2 / Math.sin(Math.PI / 32); // ≈ 20.404
    const smallCircle = makeEllipseStroke(200, 200, r, r, 32);
    const rCircle = recognizeStroke({
      rawPoints: smallCircle,
      nodes: [],
      edges: [],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 0,
      strokeUpAtMs: 160,
    });
    assert.equal(rCircle.kind, 'add_node');
    assert.equal(rCircle.nodeType, 'terminator');

    const smallDiamond = makeDiamondStroke(200, 200, 28, 28);
    const rDia = recognizeStroke({
      rawPoints: smallDiamond,
      nodes: [],
      edges: [],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 200,
      strokeUpAtMs: 360,
    });
    assert.equal(rDia.kind, 'add_node');
    assert.equal(rDia.nodeType, 'decision');
  });

  it('16. Codex 二审 R1：菱形节点可见轮廓外空白区反复涂抹绝不误删，真正穿过菱形内部才删除', () => {
    const dia = makeNode('n_dia', 0, 0, 180, 96, 'decision');
    // 笔迹完全位于菱形左上方空白外接矩形内 (x=4 处菱形上边界约 y=45.87)
    const outsideDiaScribble = [
      ...linePoints(4, -24, 4, 40, 16),
      ...linePoints(4, 40, 4, -24, 16).slice(1),
      ...linePoints(4, -24, 4, 40, 16).slice(1),
      ...linePoints(4, 40, 4, -24, 16).slice(1),
    ];
    const rOutside = recognizeStroke({
      rawPoints: outsideDiaScribble,
      nodes: [dia],
      edges: [],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 0,
      strokeUpAtMs: 200,
    });
    assert.notEqual(rOutside.kind, 'delete_node');

    // 真正反复穿过菱形中心的涂抹正常删除（带自然纵向位移避免纯一维共线退化）
    const acrossDiaScribble = [
      ...linePoints(-20, 34, 200, 42, 20),
      ...linePoints(200, 42, -20, 50, 20).slice(1),
      ...linePoints(-20, 50, 200, 58, 20).slice(1),
      ...linePoints(200, 58, -20, 66, 20).slice(1),
    ];
    const rAcross = recognizeStroke({
      rawPoints: acrossDiaScribble,
      nodes: [dia],
      edges: [],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 300,
      strokeUpAtMs: 500,
    });
    assert.equal(rAcross.kind, 'delete_node');
    assert.equal(rAcross.targetId, 'n_dia');
  });

  it('17. Codex 二审 R2：节点 C 已挂起斜杠时，A→B 有效跨节点连线（新增与重复边）均不得在 Priority 2 误删 C', () => {
    const nodeA = makeNode('n_a', -90, -90, 180, 68);
    const nodeB = makeNode('n_b', 270, 90, 180, 68);
    const nodeC = makeNode('n_c', 90, 0, 180, 68);
    const nodes = [nodeA, nodeB, nodeC];

    const first = recognizeStroke({
      rawPoints: linePoints(60, 94, 300, -26),
      nodes,
      edges: [],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 0,
      strokeUpAtMs: 100,
    });
    assert.equal(first.kind, 'pending_slash');
    assert.equal(first.pending.targetKind, 'node');
    assert.equal(first.pending.targetId, 'n_c');

    // 新增连线 A→B 穿过 C 中心
    const rAdd = recognizeStroke({
      rawPoints: linePoints(0, -56, 360, 124),
      nodes,
      edges: [],
      zoom: 1,
      pendingSlash: first.pending,
      strokeDownAtMs: 250,
      strokeUpAtMs: 380,
    });
    assert.equal(rAdd.kind, 'add_edge');
    assert.equal(rAdd.sourceId, 'n_a');
    assert.equal(rAdd.targetId, 'n_b');
    assert.ok(rAdd.flushedStroke);

    // 重复连线 A→B 同样冲刷首笔并返回 noop_duplicate_edge，绝不误删 C
    const dupEdge: SketchEdge = {
      id: 'e_ab',
      sourceId: 'n_a',
      targetId: 'n_b',
      sourceSide: 'right',
      targetSide: 'left',
    };
    const rDup = recognizeStroke({
      rawPoints: linePoints(0, -56, 360, 124),
      nodes,
      edges: [dupEdge],
      zoom: 1,
      pendingSlash: first.pending,
      strokeDownAtMs: 250,
      strokeUpAtMs: 380,
    });
    assert.equal(rDup.kind, 'noop_duplicate_edge');
    assert.ok(rDup.flushedStroke);
  });

  it('18. Codex 二审 R3：框内短距离折返后继续书写不触发误降级，仍归属 node_ink', () => {
    const node = makeNode('n_write', 0, 0, 180, 68);
    const r = recognizeStroke({
      rawPoints: [
        { x: 10, y: 10 },
        { x: 12, y: 10 },
        { x: 10, y: 10 },
        { x: 40, y: 10 },
      ],
      nodes: [node],
      edges: [],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 0,
      strokeUpAtMs: 80,
    });
    assert.equal(r.kind, 'node_ink');
    assert.equal(r.nodeId, 'n_write');
  });

  it('19. Codex 二审 R4：resampleStrokeSafe 与 resampleStroke 传入 NaN / Infinity / 超大预算仍严格受限于上限', () => {
    const hugeLine: SketchPoint[] = [
      { x: 0, y: 0 },
      { x: 1e12, y: 0 },
    ];
    for (const badMax of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1e9]) {
      const safe = resampleStrokeSafe(hugeLine, 4, badMax);
      assert.equal(safe.aborted, true);
      assert.ok(safe.points.length <= 2000);
      const compat = resampleStroke(hugeLine, 4, badMax);
      assert.ok(compat.length <= 2000);
    }
  });

  it('20. Codex 二审 R5：45° 起笔的小圆（r ≈ 20.4，32 边形）仍稳定识别为 terminator，同尺寸真实矩形仍识别为 process', () => {
    const r = 2 / Math.sin(Math.PI / 32);
    const rotatedSmallCircle: SketchPoint[] = [];
    for (let i = 0; i <= 32; i++) {
      const a = Math.PI / 4 + (i / 32) * Math.PI * 2;
      rotatedSmallCircle.push({ x: 200 + Math.cos(a) * r, y: 200 + Math.sin(a) * r });
    }
    const rCircle45 = recognizeStroke({
      rawPoints: rotatedSmallCircle,
      nodes: [],
      edges: [],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 0,
      strokeUpAtMs: 160,
    });
    assert.equal(rCircle45.kind, 'add_node');
    assert.equal(rCircle45.nodeType, 'terminator');

    const smallRect = makeRectStroke(180, 180, 42, 42);
    const rRect = recognizeStroke({
      rawPoints: smallRect,
      nodes: [],
      edges: [],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 200,
      strokeUpAtMs: 360,
    });
    assert.equal(rRect.kind, 'add_node');
    assert.equal(rRect.nodeType, 'process');
  });

  it('21. 真人试画回归：偏斜且顶部起止带抖动的手绘菱形、宽扁流程图菱形（2.4:1）均稳定识别为 decision', () => {
    // 复刻用户试画截图：顶部偏左且右上带轻微起止抖动、右侧微圆角的真实手绘菱形
    const skewedJitteredDiamond = [
      ...linePoints(150, 48, 25, 168, 18),
      ...linePoints(25, 168, 185, 242, 18).slice(1),
      ...linePoints(185, 242, 315, 138, 18).slice(1),
      ...linePoints(315, 138, 305, 126, 4).slice(1),
      ...linePoints(305, 126, 178, 66, 14).slice(1),
      ...linePoints(178, 66, 166, 62, 4).slice(1),
      ...linePoints(166, 62, 151, 49, 5).slice(1),
    ];
    const rSkewed = recognizeStroke({
      rawPoints: skewedJitteredDiamond,
      nodes: [],
      edges: [],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 0,
      strokeUpAtMs: 320,
    });
    assert.equal(rSkewed.kind, 'add_node');
    assert.equal(rSkewed.nodeType, 'decision');

    // 标准宽扁流程图菱形（240×100，原始斜边约 22.6° 接近旧 23° 硬门禁）
    const wideDiamond = [
      ...linePoints(200, 100, 320, 150, 16),
      ...linePoints(320, 150, 200, 200, 16).slice(1),
      ...linePoints(200, 200, 80, 150, 16).slice(1),
      ...linePoints(80, 150, 200, 100, 16).slice(1),
    ];
    const rWide = recognizeStroke({
      rawPoints: wideDiamond,
      nodes: [],
      edges: [],
      zoom: 1,
      pendingSlash: null,
      strokeDownAtMs: 400,
      strokeUpAtMs: 650,
    });
    assert.equal(rWide.kind, 'add_node');
    assert.equal(rWide.nodeType, 'decision');
  });

  it('22. 橡皮擦局部擦除与分层保护：擦长线尾巴/中间切分、框内局部擦字不误删节点、擦空节点及连线', () => {
    const nodeWithInk: SketchNode = {
      ...makeNode('n_ink', 100, 100, 180, 68),
      inkStrokes: [
        {
          id: 'ink_1',
          points: [
            { x: 20, y: 34 },
            { x: 140, y: 34 },
          ],
          color: '#1f2937',
          width: 3,
        },
      ],
    };
    const nodeClean = makeNode('n_clean', 420, 100, 180, 68);
    const edge: SketchEdge = {
      id: 'e_1',
      sourceId: 'n_ink',
      targetId: 'n_clean',
      sourceSide: 'right',
      targetSide: 'left',
    };
    // 仅 2 端点的超长直线（验证局部擦除先均匀重采样，绝不漏切）
    const longFreeStroke = {
      id: 'free_long',
      points: [
        { x: 100, y: 300 },
        { x: 400, y: 300 },
      ],
      color: '#1f2937',
      width: 3,
    };
    const doc = {
      nodes: [nodeWithInk, nodeClean],
      edges: [edge],
      freeStrokes: [longFreeStroke],
    };

    // 1) 空划未命中任何对象，原引用不变
    const miss = computeEraseTargets(doc, linePoints(0, 0, 20, 20, 4), 1);
    assert.equal(miss.totalCount, 0);
    assert.equal(applyEraseTargets(doc, miss), doc);

    // 2) 擦掉长直线多余尾巴（x: 310..420）：保留前半段（约 x: 100..294），仍是 1 笔
    const trimTail = computeEraseTargets(doc, linePoints(310, 300, 420, 300, 8), 1);
    assert.equal(trimTail.trimmedStrokeCount, 1);
    assert.equal(trimTail.erasedStrokeCount, 0);
    const afterTrim = applyEraseTargets(doc, trimTail);
    assert.equal(afterTrim.freeStrokes.length, 1);
    assert.equal(afterTrim.freeStrokes[0].id, 'free_long');
    const maxXAfterTrim = Math.max(...afterTrim.freeStrokes[0].points.map((p) => p.x));
    assert.ok(maxXAfterTrim < 305 && maxXAfterTrim > 260, `unexpected tail x=${maxXAfterTrim}`);

    // 3) 从中间擦断剩余线段（x=195 竖划）：自动切分为左右 2 段独立笔迹
    const splitMid = computeEraseTargets(afterTrim, linePoints(195, 280, 195, 320, 6), 1);
    assert.equal(splitMid.trimmedStrokeCount, 1);
    let seq = 1;
    const afterMid = applyEraseTargets(afterTrim, splitMid, () => `stk_split_${seq++}`);
    assert.equal(afterMid.freeStrokes.length, 2);
    assert.equal(afterMid.freeStrokes[0].id, 'free_long');
    assert.equal(afterMid.freeStrokes[1].id, 'stk_split_1');

    // 4) 擦除节点框内草字的右半段：仅缩短该草字，绝不误删外框节点 n_ink
    const hitInkTail = computeEraseTargets(doc, linePoints(205, 134, 260, 134, 6), 1);
    assert.equal(hitInkTail.nodeInkSplits.has('ink_1'), true);
    assert.equal(hitInkTail.nodeIds.has('n_ink'), false);
    const afterInk = applyEraseTargets(doc, hitInkTail);
    assert.equal(afterInk.nodes.length, 2);
    assert.equal(afterInk.nodes[0].inkStrokes.length, 1);
    const inkMaxX = Math.max(...afterInk.nodes[0].inkStrokes[0].points.map((p) => p.x));
    assert.ok(inkMaxX < 100 && inkMaxX > 60, `unexpected ink maxX=${inkMaxX}`);

    // 5) 划过无草字节点 n_clean：同时删除该节点及其关联连线 e_1
    const hitNode = computeEraseTargets(afterInk, linePoints(480, 120, 520, 140, 5), 1);
    assert.equal(hitNode.nodeIds.has('n_clean'), true);
    assert.equal(hitNode.edgeIds.has('e_1'), true);
    const afterNode = applyEraseTargets(afterInk, hitNode);
    assert.equal(afterNode.nodes.length, 1);
    assert.equal(afterNode.edges.length, 0);

    // 6) 可调橡皮擦半径：同一偏移 20px 的擦除轨迹，小半径(8px)不误伤、大半径(28px)准确命中
    const offsetLine = linePoints(200, 320, 260, 320, 6);
    const smallMiss = computeEraseTargets(doc, offsetLine, 1, 8);
    assert.equal(smallMiss.totalCount, 0);
    const largeHit = computeEraseTargets(doc, offsetLine, 1, 28);
    assert.equal(largeHit.freeStrokeSplits.has('free_long'), true);
  });

  it('23. 多笔端点吸合拼环：2 笔/4 笔带角部空隙的矩形与菱形均可识别，且防小号「口」误合', () => {
    // 1) 4 笔独立直线组成矩形，四角各留 14px 空隙
    const sTop = { id: 's_top', points: linePoints(114, 100, 286, 100, 12), color: '#1f2937', width: 3 };
    const sRight = { id: 's_right', points: linePoints(300, 114, 300, 186, 10), color: '#1f2937', width: 3 };
    const sBottom = { id: 's_bot', points: linePoints(286, 200, 114, 200, 12), color: '#1f2937', width: 3 };
    const sLeft = { id: 's_left', points: linePoints(100, 186, 100, 114, 10), color: '#1f2937', width: 3 };
    const mRect4 = recognizeMultiStrokeShape(sLeft, [sTop, sRight, sBottom], [], 1);
    assert.ok(mRect4);
    assert.equal(mRect4.nodeType, 'process');
    assert.equal(mRect4.consumedFreeStrokeIds.length, 3);
    assert.equal(mRect4.rawStrokes.length, 4);

    // 2) 2 笔「┌ + ┘」拼矩形（角部留 12px 空隙）
    const sTL = {
      id: 's_tl',
      points: [...linePoints(100, 190, 100, 100, 10), ...linePoints(100, 100, 270, 100, 12).slice(1)],
      color: '#1f2937',
      width: 3,
    };
    const sBR = {
      id: 's_br',
      points: [...linePoints(280, 108, 280, 200, 10), ...linePoints(280, 200, 108, 200, 12).slice(1)],
      color: '#1f2937',
      width: 3,
    };
    const mRect2 = recognizeMultiStrokeShape(sBR, [sTL], [], 1);
    assert.ok(mRect2);
    assert.equal(mRect2.nodeType, 'process');
    assert.deepEqual(mRect2.consumedFreeStrokeIds, ['s_tl']);

    // 3) 2 笔「∧ + ∨」拼宽扁菱形（带 10px 缺口）
    const sDiaTop = {
      id: 's_d1',
      points: [...linePoints(100, 150, 200, 95, 10), ...linePoints(200, 95, 300, 150, 10).slice(1)],
      color: '#1f2937',
      width: 3,
    };
    const sDiaBot = {
      id: 's_d2',
      points: [...linePoints(294, 158, 200, 205, 10), ...linePoints(200, 205, 106, 158, 10).slice(1)],
      color: '#1f2937',
      width: 3,
    };
    const mDia2 = recognizeMultiStrokeShape(sDiaBot, [sDiaTop], [], 1);
    assert.ok(mDia2);
    assert.equal(mDia2.nodeType, 'decision');

    // 4) 框外随手写的小号「口」（34×30px < 60×40 门槛）绝不误合并成步骤框
    const small1 = {
      id: 'sm_1',
      points: [...linePoints(100, 130, 100, 100, 6), ...linePoints(100, 100, 134, 100, 6).slice(1)],
      color: '#1f2937',
      width: 3,
    };
    const small2 = {
      id: 'sm_2',
      points: [...linePoints(134, 102, 134, 130, 6), ...linePoints(134, 130, 102, 130, 6).slice(1)],
      color: '#1f2937',
      width: 3,
    };
    const mSmall = recognizeMultiStrokeShape(small2, [small1], [], 1);
    assert.equal(mSmall, null);
  });
});
