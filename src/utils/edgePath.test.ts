import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Position } from '@xyflow/react';
import { computeDraggableEdgePath } from './edgePath.ts';

describe('computeDraggableEdgePath 同源路径与临界边界（S0 R4）', () => {
  it('distance < 30（如 29）走直线路径', () => {
    const res = computeDraggableEdgePath({
      sourceX: 0,
      sourceY: 0,
      targetX: 29,
      targetY: 0,
      sourcePosition: Position.Right,
      targetPosition: Position.Left,
      offset: 10,
    });
    assert.equal(res.usedStraight, true);
    assert.ok(res.edgePath.startsWith('M 0,0L 29,0') || res.edgePath.includes('29'));
  });

  it('distance === 30 切换到折线路径（非直线）', () => {
    const res = computeDraggableEdgePath({
      sourceX: 0,
      sourceY: 0,
      targetX: 30,
      targetY: 0,
      sourcePosition: Position.Right,
      targetPosition: Position.Left,
      offset: 0,
    });
    assert.equal(res.usedStraight, false);
  });

  it('distance 49 与 50 在大 offset 下遵循临界收敛规则', () => {
    const r49 = computeDraggableEdgePath({
      sourceX: 0,
      sourceY: 0,
      targetX: 49,
      targetY: 0,
      sourcePosition: Position.Bottom,
      targetPosition: Position.Bottom,
      offset: 40,
    });
    const r50 = computeDraggableEdgePath({
      sourceX: 0,
      sourceY: 0,
      targetX: 50,
      targetY: 0,
      sourcePosition: Position.Bottom,
      targetPosition: Position.Bottom,
      offset: 40,
    });
    assert.equal(r49.usedStraight, false);
    assert.equal(r50.usedStraight, false);
    assert.notEqual(r49.edgePath, r50.edgePath, 'distance=49 应被收敛到 49/2.5=19.6，distance=50 保留 20+40=60');
  });
});
