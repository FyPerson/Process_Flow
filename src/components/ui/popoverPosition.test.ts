import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computePopoverPosition } from './popoverPosition';

test('computePopoverPosition: 默认向下左对齐', () => {
  const pos = computePopoverPosition({
    trigger: { top: 10, left: 100, right: 200, bottom: 42, width: 100, height: 32 },
    popoverWidth: 260,
    popoverHeight: 180,
    viewportWidth: 1280,
    viewportHeight: 800,
    align: 'start',
  });
  assert.deepEqual(pos, { top: 48, left: 100 });
});

test('computePopoverPosition: 右对齐且右侧不溢出视口', () => {
  const pos = computePopoverPosition({
    trigger: { top: 10, left: 1180, right: 1260, bottom: 42, width: 80, height: 32 },
    popoverWidth: 220,
    popoverHeight: 160,
    viewportWidth: 1280,
    viewportHeight: 800,
    align: 'end',
  });
  assert.deepEqual(pos, { top: 48, left: 1040 });
});

test('computePopoverPosition: 贴右边缘左对齐时自动钳回视口内', () => {
  const pos = computePopoverPosition({
    trigger: { top: 10, left: 1150, right: 1250, bottom: 42, width: 100, height: 32 },
    popoverWidth: 260,
    popoverHeight: 160,
    viewportWidth: 1280,
    viewportHeight: 800,
    align: 'start',
  });
  assert.deepEqual(pos, { top: 48, left: 1012 });
});

test('computePopoverPosition: 底部放不下时自动向上翻转', () => {
  const pos = computePopoverPosition({
    trigger: { top: 720, left: 100, right: 200, bottom: 752, width: 100, height: 32 },
    popoverWidth: 220,
    popoverHeight: 180,
    viewportWidth: 1280,
    viewportHeight: 800,
    align: 'start',
  });
  assert.deepEqual(pos, { top: 534, left: 100 });
});
