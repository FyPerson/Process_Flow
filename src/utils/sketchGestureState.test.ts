import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  createInitialGestureState,
  isPalmTouch,
  reducePointerDown,
  reducePointerEnd,
  reducePointerMove,
} from './sketchGestureState.ts';
import type { SketchViewport } from '../types/sketch.ts';

const VP: SketchViewport = { x: 0, y: 0, zoom: 1 };

describe('sketchGestureState — 统一指针手势状态机', () => {
  it('1. Claude R1：手掌先贴屏（被过滤）→ 后续手指 isPrimary=false 正常落笔并提交', () => {
    let s = createInitialGestureState();
    // 手掌接触面 56×50 > 42，被过滤不入 activePointers
    const rPalm = reducePointerDown(
      s,
      { pointerId: 10, pointerType: 'touch', isPrimary: true, x: 50, y: 50, width: 56, height: 50 },
      { toolMode: 'recognize', viewport: VP },
    );
    assert.equal(isPalmTouch({ pointerType: 'touch', width: 56, height: 50 }), true);
    assert.equal(rPalm.state.phase, 'idle');
    assert.equal(rPalm.state.activePointers.size, 0);
    s = rPalm.state;

    // 紧接着手指/被动笔落下（浏览器标记 isPrimary=false）
    const rDown = reducePointerDown(
      s,
      { pointerId: 11, pointerType: 'touch', isPrimary: false, x: 100, y: 100, width: 12, height: 12 },
      { toolMode: 'recognize', viewport: VP },
    );
    assert.equal(rDown.state.phase, 'drawing');
    assert.equal(rDown.state.activePointers.size, 1);
    s = rDown.state;

    const rMove = reducePointerMove(
      s,
      { pointerId: 11, pointerType: 'touch', isPrimary: false, x: 160, y: 140 },
      { viewport: VP },
    );
    assert.equal(rMove.state.draftScreenPoints.length, 2);
    s = rMove.state;

    // 手掌始终不抬，手指抬起应正常提交一笔
    const rUp = reducePointerEnd(s, { pointerId: 11, x: 180, y: 150 }, 'pointerup', { viewport: VP });
    assert.equal(rUp.state.phase, 'idle');
    assert.equal(rUp.effects.length, 1);
    assert.equal(rUp.effects[0].type, 'commit_stroke');
    s = rUp.state;

    // 手掌依然不抬，连续写第二笔（isPrimary=false）同样成功
    const rDown2 = reducePointerDown(
      s,
      { pointerId: 12, pointerType: 'touch', isPrimary: false, x: 200, y: 100, width: 10, height: 10 },
      { toolMode: 'recognize', viewport: VP },
    );
    assert.equal(rDown2.state.phase, 'drawing');
    // 书写途中手掌抬起/取消：幂等空操作，绝不影响正在进行的第二笔
    const rPalmUp = reducePointerEnd(rDown2.state, { pointerId: 10, x: 50, y: 50 }, 'pointerup', {
      viewport: VP,
    });
    assert.equal(rPalmUp.state.phase, 'drawing');
    assert.equal(rPalmUp.effects.length, 0);

    const rUp2 = reducePointerEnd(rPalmUp.state, { pointerId: 12, x: 240, y: 120 }, 'pointerup', {
      viewport: VP,
    });
    assert.equal(rUp2.state.phase, 'idle');
    assert.equal(rUp2.effects[0].type, 'commit_stroke');
  });

  it('2. 第二指（isPrimary=false）到达时立即中止未完成笔迹、冲刷挂起首笔并切入 pinching', () => {
    let s = createInitialGestureState();
    s = reducePointerDown(
      s,
      { pointerId: 1, pointerType: 'touch', isPrimary: true, x: 100, y: 100 },
      { toolMode: 'recognize', viewport: VP },
    ).state;
    s = reducePointerMove(
      s,
      { pointerId: 1, pointerType: 'touch', x: 120, y: 110 },
      { viewport: VP },
    ).state;

    const r2 = reducePointerDown(
      s,
      { pointerId: 2, pointerType: 'touch', isPrimary: false, x: 300, y: 100 },
      { toolMode: 'recognize', viewport: VP },
    );
    assert.equal(r2.state.phase, 'pinching');
    assert.deepEqual(r2.state.pinchIds, [1, 2]);
    assert.deepEqual(
      r2.effects.map((e) => e.type),
      ['discard_stroke', 'flush_pending_slash'],
    );
  });

  it('3. 三指交互：非参与指退出继续平滑缩放；参与指先退出（仍剩 2 指）立即冻结至全部抬起', () => {
    let s = createInitialGestureState();
    s = reducePointerDown(
      s,
      { pointerId: 1, pointerType: 'touch', x: 100, y: 100 },
      { toolMode: 'recognize', viewport: VP },
    ).state;
    s = reducePointerDown(
      s,
      { pointerId: 2, pointerType: 'touch', x: 200, y: 100 },
      { toolMode: 'recognize', viewport: VP },
    ).state;
    assert.equal(s.phase, 'pinching');
    assert.deepEqual(s.pinchIds, [1, 2]);

    // 第 3 指加入：pinchIds 不变，不中断缩放
    s = reducePointerDown(
      s,
      { pointerId: 3, pointerType: 'touch', x: 150, y: 200 },
      { toolMode: 'recognize', viewport: VP },
    ).state;
    assert.equal(s.phase, 'pinching');
    assert.deepEqual(s.pinchIds, [1, 2]);
    assert.equal(s.activePointers.size, 3);

    // 非参与的第 3 指先抬起：继续保持 pinching
    s = reducePointerEnd(s, { pointerId: 3, x: 150, y: 200 }, 'pointerup', { viewport: VP }).state;
    assert.equal(s.phase, 'pinching');
    assert.deepEqual(s.pinchIds, [1, 2]);

    // 再压下第 4 指，然后让参与缩放的指针 1 先抬起（仍剩指针 2 和 4 共 2 指）
    s = reducePointerDown(
      s,
      { pointerId: 4, pointerType: 'touch', x: 250, y: 200 },
      { toolMode: 'recognize', viewport: VP },
    ).state;
    const rParticipantUp = reducePointerEnd(s, { pointerId: 1, x: 100, y: 100 }, 'pointerup', {
      viewport: VP,
    });
    assert.equal(rParticipantUp.state.phase, 'cooldown_until_all_up');
    assert.equal(rParticipantUp.state.pinchIds, null);
    assert.equal(rParticipantUp.state.activePointers.size, 2);

    // 冷却期内只剩 1 指仍冻结，必须全部抬起才回 idle
    const r2Up = reducePointerEnd(rParticipantUp.state, { pointerId: 2, x: 200, y: 100 }, 'pointerup', {
      viewport: VP,
    });
    assert.equal(r2Up.state.phase, 'cooldown_until_all_up');
    const r4Up = reducePointerEnd(r2Up.state, { pointerId: 4, x: 250, y: 200 }, 'pointerup', {
      viewport: VP,
    });
    assert.equal(r4Up.state.phase, 'idle');
  });

  it('4. 选择模式 panning 正常抬起与取消后回 idle，立即可开始新笔，重复取消幂等', () => {
    let s = createInitialGestureState();
    s = reducePointerDown(
      s,
      { pointerId: 5, pointerType: 'touch', x: 50, y: 50 },
      { toolMode: 'select', viewport: VP, hitNode: null },
    ).state;
    assert.equal(s.phase, 'panning');

    const rMove = reducePointerMove(
      s,
      { pointerId: 5, pointerType: 'touch', x: 90, y: 70 },
      { viewport: VP },
    );
    assert.equal(rMove.effects[0].type, 'update_viewport');
    assert.deepEqual(rMove.effects[0].viewport, { x: 40, y: 20, zoom: 1 });
    s = rMove.state;

    // 正常抬起回到 idle
    const rUp = reducePointerEnd(s, { pointerId: 5, x: 90, y: 70 }, 'pointerup', { viewport: VP });
    assert.equal(rUp.state.phase, 'idle');

    // 重复取消幂等空操作
    const rDupCancel = reducePointerEnd(rUp.state, { pointerId: 5, x: 90, y: 70 }, 'pointercancel', {
      viewport: VP,
    });
    assert.equal(rDupCancel.state.phase, 'idle');
    assert.equal(rDupCancel.effects.length, 0);

    // 立刻再次落笔正常进入 drawing
    const rNext = reducePointerDown(
      rDupCancel.state,
      { pointerId: 6, pointerType: 'touch', x: 100, y: 100 },
      { toolMode: 'recognize', viewport: VP },
    );
    assert.equal(rNext.state.phase, 'drawing');
  });

  it('5. dragging 遇 pointercancel / lostpointercapture 回滚原坐标，遇双指同样回滚并切 pinching', () => {
    let s = createInitialGestureState();
    s = reducePointerDown(
      s,
      { pointerId: 7, pointerType: 'touch', x: 100, y: 100 },
      { toolMode: 'select', viewport: VP, hitNode: { id: 'n_1', x: 80, y: 90 } },
    ).state;
    assert.equal(s.phase, 'dragging');

    const rCancel = reducePointerEnd(s, { pointerId: 7, x: 150, y: 160 }, 'lostpointercapture', {
      viewport: VP,
    });
    assert.equal(rCancel.state.phase, 'idle');
    assert.deepEqual(rCancel.effects, [{ type: 'rollback_drag', nodeId: 'n_1', origin: { x: 80, y: 90 } }]);

    // 选择模式拖动中途第二指落下：回滚拖动并切入 pinching
    s = reducePointerDown(
      rCancel.state,
      { pointerId: 8, pointerType: 'touch', x: 100, y: 100 },
      { toolMode: 'select', viewport: VP, hitNode: { id: 'n_1', x: 80, y: 90 } },
    ).state;
    const rPinch = reducePointerDown(
      s,
      { pointerId: 9, pointerType: 'touch', x: 240, y: 100 },
      { toolMode: 'select', viewport: VP },
    );
    assert.equal(rPinch.state.phase, 'pinching');
    assert.deepEqual(rPinch.effects, [{ type: 'rollback_drag', nodeId: 'n_1', origin: { x: 80, y: 90 } }]);
  });

  it('6. 鼠标仅左键可启动，右键忽略', () => {
    const s = createInitialGestureState();
    const rRight = reducePointerDown(
      s,
      { pointerId: 1, pointerType: 'mouse', button: 2, x: 10, y: 10 },
      { toolMode: 'recognize', viewport: VP },
    );
    assert.equal(rRight.state.phase, 'idle');
    const rLeft = reducePointerDown(
      s,
      { pointerId: 1, pointerType: 'mouse', button: 0, x: 10, y: 10 },
      { toolMode: 'recognize', viewport: VP },
    );
    assert.equal(rLeft.state.phase, 'drawing');
  });

  it('7. 混合指针类型（touch+mouse / mouse+touch）绝不破坏进行中的书写/拖动，也不误拼 pinching', () => {
    // 场景 A：touch 正在 drawing，此时 mouse 按下/抬起，必须忽略不影响正在画的笔迹
    let s = createInitialGestureState();
    s = reducePointerDown(
      s,
      { pointerId: 1, pointerType: 'touch', x: 100, y: 100 },
      { toolMode: 'recognize', viewport: VP },
    ).state;
    const rStrayMouseDown = reducePointerDown(
      s,
      { pointerId: 2, pointerType: 'mouse', button: 0, x: 200, y: 200 },
      { toolMode: 'recognize', viewport: VP },
    );
    assert.equal(rStrayMouseDown.state.phase, 'drawing');
    assert.equal(rStrayMouseDown.state.activePointers.size, 1);
    const rStrayMouseUp = reducePointerEnd(
      rStrayMouseDown.state,
      { pointerId: 2, x: 200, y: 200 },
      'pointerup',
      { viewport: VP },
    );
    assert.equal(rStrayMouseUp.state.phase, 'drawing');
    assert.equal(rStrayMouseUp.effects.length, 0);

    // 场景 B：mouse 正在 drawing，额外 touch 落下不误拼 pinching
    let s2 = createInitialGestureState();
    s2 = reducePointerDown(
      s2,
      { pointerId: 10, pointerType: 'mouse', button: 0, x: 50, y: 50 },
      { toolMode: 'recognize', viewport: VP },
    ).state;
    const rTouchDuringMouse = reducePointerDown(
      s2,
      { pointerId: 11, pointerType: 'touch', x: 150, y: 50 },
      { toolMode: 'recognize', viewport: VP },
    );
    assert.equal(rTouchDuringMouse.state.phase, 'drawing');
    assert.equal(rTouchDuringMouse.state.pinchIds, null);

    // 场景 C（Codex R6）：pinching 与 cooldown_until_all_up 期间并发鼠标/笔按下被忽略，两指全抬后正常回归 idle
    let s3 = createInitialGestureState();
    s3 = reducePointerDown(
      s3,
      { pointerId: 20, pointerType: 'touch', x: 100, y: 100 },
      { toolMode: 'recognize', viewport: VP },
    ).state;
    s3 = reducePointerDown(
      s3,
      { pointerId: 21, pointerType: 'touch', x: 200, y: 100 },
      { toolMode: 'recognize', viewport: VP },
    ).state;
    assert.equal(s3.phase, 'pinching');
    // 缩放期间按下鼠标左键和笔：全部忽略不入 activePointers
    s3 = reducePointerDown(
      s3,
      { pointerId: 22, pointerType: 'mouse', button: 0, x: 50, y: 50 },
      { toolMode: 'recognize', viewport: VP },
    ).state;
    s3 = reducePointerDown(
      s3,
      { pointerId: 23, pointerType: 'pen', x: 60, y: 60 },
      { toolMode: 'recognize', viewport: VP },
    ).state;
    assert.equal(s3.activePointers.size, 2);

    // 抬起一指进 cooldown，期间再来鼠标左键同样忽略
    s3 = reducePointerEnd(s3, { pointerId: 20, x: 100, y: 100 }, 'pointerup', { viewport: VP }).state;
    assert.equal(s3.phase, 'cooldown_until_all_up');
    s3 = reducePointerDown(
      s3,
      { pointerId: 24, pointerType: 'mouse', button: 0, x: 70, y: 70 },
      { toolMode: 'recognize', viewport: VP },
    ).state;
    assert.equal(s3.activePointers.size, 1);

    // 抬起第二指后干净回归 idle
    s3 = reducePointerEnd(s3, { pointerId: 21, x: 200, y: 100 }, 'pointerup', { viewport: VP }).state;
    assert.equal(s3.phase, 'idle');
  });
});
