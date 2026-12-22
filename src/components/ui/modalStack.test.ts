import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  getActiveModalStackSnapshot,
  isTopModal,
  pushModal,
  removeModal,
  resetModalStackForTest,
} from './modalStack';

test('modalStack: 后进先出，仅栈顶活动弹窗为 top（P4 R2）', () => {
  resetModalStackForTest();
  pushModal('m1');
  assert.equal(isTopModal('m1'), true);

  pushModal('m2');
  assert.equal(isTopModal('m1'), false);
  assert.equal(isTopModal('m2'), true);

  // 关闭栈顶 m2 后，m1 恢复成为栈顶
  removeModal('m2');
  assert.equal(isTopModal('m1'), true);
  assert.equal(isTopModal('m2'), false);

  // 重复 push 移到栈顶不产生重复项
  pushModal('m3');
  pushModal('m1');
  assert.deepEqual(getActiveModalStackSnapshot(), ['m3', 'm1']);
  assert.equal(isTopModal('m1'), true);

  removeModal('m1');
  removeModal('m3');
  assert.equal(isTopModal('m3'), false);
  assert.deepEqual(getActiveModalStackSnapshot(), []);
});
