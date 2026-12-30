import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ShortIdSchema } from '../../server/schemas/canvas.ts';
import { newSketchSessionId, newStrokeId } from './ids.ts';
import {
  clampZoom,
  computeContentBounds,
  computeEdgeGeometry,
  decimateStrokeForStorage,
  screenToWorld,
  worldToScreen,
  zoomViewportAroundPoint,
} from './sketchGeometry.ts';
import type { SketchDocument, SketchNode } from '../types/sketch.ts';

function makeNode(id: string, x: number, y: number, width = 180, height = 68): SketchNode {
  return { id, type: 'process', x, y, width, height, label: '步骤', inkStrokes: [] };
}

describe('sketchGeometry & 新增 ID 规范', () => {
  it('1. newStrokeId 与 newSketchSessionId 均符合服务端 ShortIdSchema 且不冲突', () => {
    const sId = newStrokeId();
    const sessId = newSketchSessionId();
    assert.match(sId, /^stk_[A-Za-z0-9_-]{10}$/);
    assert.match(sessId, /^sks_[A-Za-z0-9_-]{10}$/);
    assert.doesNotThrow(() => ShortIdSchema.parse(sId));
    assert.doesNotThrow(() => ShortIdSchema.parse(sessId));
  });

  it('2. screenToWorld / worldToScreen 互逆且 zoom 钳位于 [0.25, 3.0]', () => {
    assert.equal(clampZoom(0.05), 0.25);
    assert.equal(clampZoom(8), 3.0);
    const vp = { x: 120, y: -40, zoom: 1.5 };
    const w = screenToWorld({ x: 420, y: 260 }, vp);
    const s = worldToScreen(w, vp);
    assert.ok(Math.abs(s.x - 420) < 1e-6);
    assert.ok(Math.abs(s.y - 260) < 1e-6);
  });

  it('3. computeContentBounds 纳入负坐标、绕出节点外接盒的连线曲线弧顶、箭头与墨迹', () => {
    const a = makeNode('n_a', -200, 0, 180, 68);
    const b = makeNode('n_b', -200, 160, 180, 68);
    // 同侧 right → right 连线会向右突出到节点外接盒之外
    const edgeGeom = computeEdgeGeometry(a, b, 'right', 'right');
    const maxCurveX = Math.max(...edgeGeom.samples.map((p) => p.x));
    assert.ok(maxCurveX > a.x + a.width + 10, '同侧曲线应凸出节点右侧');

    const doc: SketchDocument = {
      version: 1,
      sessionId: newSketchSessionId(),
      title: '测试',
      nodes: [a, b],
      edges: [{ id: 'e_1', sourceId: 'n_a', targetId: 'n_b', sourceSide: 'right', targetSide: 'right' }],
      freeStrokes: [{ id: 'stk_1', points: [{ x: -300, y: -50 }, { x: -250, y: -40 }], color: '#1f2937', width: 4 }],
      sessionOwnerId: null,
      updatedAt: 1000,
    };
    const bounds = computeContentBounds(doc, 48);
    assert.ok(bounds !== null);
    assert.ok(bounds.minX <= -300 - 2 - 48 + 0.2);
    assert.ok(bounds.maxX >= maxCurveX + 2 + 48 - 0.2, '联合外接盒必须覆盖突出曲线弧顶');
  });

  it('4. decimateStrokeForStorage 将 240 点复杂曲线保形抽稀至 <= 60 点并保留首尾', () => {
    const dense = Array.from({ length: 240 }, (_, i) => ({
      x: i * 2.13,
      y: Math.sin(i / 8) * 35 + Math.cos(i / 3) * 4,
    }));
    const out = decimateStrokeForStorage(dense, 1, 60);
    assert.ok(out.length <= 60 && out.length >= 2);
    assert.equal(out[0].x, 0);
    assert.equal(out[out.length - 1].x, Math.round(dense[dense.length - 1].x * 10) / 10);
  });

  it('5. computeContentBounds 遇非法 NaN stroke.width 不静默丢弃整条笔迹', () => {
    const doc: SketchDocument = {
      version: 1,
      sessionId: newSketchSessionId(),
      title: '异常线宽',
      nodes: [],
      edges: [],
      freeStrokes: [{ id: 'stk_nan', points: [{ x: 10, y: 20 }, { x: 60, y: 80 }], color: '#1f2937', width: Number.NaN }],
      sessionOwnerId: null,
      updatedAt: 1000,
    };
    const bounds = computeContentBounds(doc, 10);
    assert.ok(bounds !== null);
    assert.ok(bounds.minX <= 10 - 1.5 - 10 + 0.2);
    assert.ok(bounds.maxY >= 80 + 1.5 + 10 - 0.2);
  });

  it('6. Codex R7/R8/R9：大有限数 roundCoord 不溢出；超长锯齿迭代 DP 零栈溢出；异常 sampleSteps 兜底', () => {
    // R7：1e308 经 roundCoord 仍保持有限
    const big = 1e308;
    const roundedBig = computeContentBounds(
      {
        nodes: [],
        edges: [],
        freeStrokes: [{ id: 'stk_big', points: [{ x: big, y: -big }], color: '#1f2937', width: 2 }],
      },
      0,
    );
    assert.ok(roundedBig !== null);
    assert.equal(Number.isFinite(roundedBig.maxX), true);
    assert.equal(Number.isFinite(roundedBig.minY), true);

    // R8：5000 点长锯齿笔迹调用 decimateStrokeForStorage 不栈溢出且快速收口至 <= 60 点
    const zigzag = Array.from({ length: 5000 }, (_, i) => ({ x: i, y: (i % 2) * 20 }));
    const decimated = decimateStrokeForStorage(zigzag, 1, 60);
    assert.ok(decimated.length <= 60 && decimated.length >= 2);

    // R9：computeEdgeGeometry 遇 NaN / Infinity / 小数 / 超大步数安全回退不抛错
    const a = makeNode('n_a', 0, 0);
    const b = makeNode('n_b', 300, 0);
    for (const badStep of [Number.NaN, Number.POSITIVE_INFINITY, 12.7, 999999]) {
      const g = computeEdgeGeometry(a, b, 'right', 'left', badStep);
      assert.ok(g.samples.length >= 5 && g.samples.length <= 257);
      const last = g.samples[g.samples.length - 1];
      assert.equal(last.x, g.end.x);
      assert.equal(last.y, g.end.y);
    }
  });

  it('7. zoomViewportAroundPoint 围绕光标锚点缩放时不漂移且受限于 [0.25, 3.0]', () => {
    const startVp = { x: 80, y: -30, zoom: 0.6 };
    const cursor = { x: 440, y: 270 };
    const worldBefore = screenToWorld(cursor, startVp);

    const zoomedIn = zoomViewportAroundPoint(startVp, cursor, 1.5);
    assert.equal(zoomedIn.zoom, 1.5);
    const screenAfter = worldToScreen(worldBefore, zoomedIn);
    assert.ok(Math.abs(screenAfter.x - cursor.x) < 0.2);
    assert.ok(Math.abs(screenAfter.y - cursor.y) < 0.2);

    const clampedMin = zoomViewportAroundPoint(startVp, cursor, 0.05);
    assert.equal(clampedMin.zoom, 0.25);
    const clampedMax = zoomViewportAroundPoint(startVp, cursor, 9.5);
    assert.equal(clampedMax.zoom, 3.0);
  });
});
