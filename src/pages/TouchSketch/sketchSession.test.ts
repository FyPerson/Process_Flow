import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { SketchDocument } from '../../types/sketch.ts';
import {
  evaluateLeaveAttempt,
  initSketchSession,
  isIdleTimeoutDue,
  reduceSessionEvent,
  resolveTabSessionIdentity,
  shouldRegisterBeforeUnload,
  SKETCH_IDLE_TIMEOUT_MS,
} from './sketchSession.ts';

function makeDoc(overrides: Partial<SketchDocument> = {}): SketchDocument {
  return {
    version: 1,
    sessionId: 'sks_orig0001',
    title: '白板草稿',
    nodes: [
      {
        id: 'n_1',
        type: 'process',
        x: 100,
        y: 100,
        width: 180,
        height: 68,
        label: '步骤 1',
        inkStrokes: [],
      },
    ],
    edges: [],
    freeStrokes: [],
    sessionOwnerId: null,
    convertedCanvasId: null,
    updatedAt: 1_000_000,
    ...overrides,
  };
}

describe('TouchSketch sketchSession — 双凭证、跨窗接管、30分钟空闲、账号迁移与离页仲裁', () => {
  it('1. 双凭证三对照：/sketch 路径刷新与同运行时 SPA 切回可自动恢复；在 / 复制标签页→F5→SPA 进 /sketch 绝不绕过防护', () => {
    // (a) 确证 /sketch 刷新
    const reloadSketch = resolveTabSessionIdentity({
      navType: 'reload',
      navEntryName: 'http://172.16.0.138:3001/sketch',
      storedTabId: 'sks_orig0001',
      inMemoryTabId: null,
      nextSessionId: () => 'sks_new_unused',
    });
    assert.equal(reloadSketch.isConfirmedSameTab, true);
    assert.equal(reloadSketch.tabSessionId, 'sks_orig0001');

    // (b) 同 JS 运行时 SPA 切回
    const spaReturn = resolveTabSessionIdentity({
      navType: 'navigate',
      navEntryName: 'http://172.16.0.138:3001/',
      storedTabId: 'sks_orig0001',
      inMemoryTabId: 'sks_orig0001',
      nextSessionId: () => 'sks_new_unused',
    });
    assert.equal(spaReturn.isConfirmedSameTab, true);
    assert.equal(spaReturn.tabSessionId, 'sks_orig0001');

    // (c) Claude R2 反例：在 / 复制标签页→按 F5（navType=reload 但 pathname='/'）→SPA 进 /sketch
    const dupHomeReload = resolveTabSessionIdentity({
      navType: 'reload',
      navEntryName: 'http://172.16.0.138:3001/',
      storedTabId: 'sks_orig0001',
      inMemoryTabId: null,
      nextSessionId: () => 'sks_isolated_b',
    });
    assert.equal(dupHomeReload.isConfirmedSameTab, false);
    assert.equal(dupHomeReload.tabSessionId, 'sks_isolated_b');
    assert.equal(dupHomeReload.shouldPersistTabId, true);

    // (d) 直接复制 /sketch 标签页（navigate + inMemory=null）同样换发新 ID 进 awaiting_choice
    const directDup = resolveTabSessionIdentity({
      navType: 'navigate',
      navEntryName: 'http://172.16.0.138:3001/sketch',
      storedTabId: 'sks_orig0001',
      inMemoryTabId: null,
      nextSessionId: () => 'sks_isolated_c',
    });
    assert.equal(directDup.isConfirmedSameTab, false);
    const boot = initSketchSession({
      identity: directDup,
      savedResult: { status: 'ok', doc: makeDoc() },
      authStatus: 'unauthenticated',
      authUserId: null,
      nowWallMs: 1_060_000,
    });
    assert.equal(boot.state.phase.kind, 'awaiting_choice');
    assert.equal(boot.state.phase.reason, 'old_draft');
  });

  it('2. 29分59秒进 checking_auth 后跨过 30 分钟 或 清场后迟到鉴权回调均受 epoch 与墙钟重算保护', () => {
    const saved = makeDoc({ sessionOwnerId: 42, updatedAt: 1_000_000 });
    const identity = resolveTabSessionIdentity({
      navType: 'reload',
      navEntryName: 'http://localhost:5173/sketch',
      storedTabId: 'sks_orig0001',
      inMemoryTabId: null,
    });

    // 29 分 59 秒挂载，auth 尚在 loading
    const boot = initSketchSession({
      identity,
      savedResult: { status: 'ok', doc: saved },
      authStatus: 'loading',
      authUserId: null,
      nowWallMs: 1_000_000 + SKETCH_IDLE_TIMEOUT_MS - 1000,
    });
    assert.equal(boot.state.phase.kind, 'checking_auth');
    const epoch1 = boot.state.phase.epoch;

    // 3 秒后 auth 返回（此时已跨过 30 分钟），不得自动恢复，必须切 awaiting_choice
    const expiredAuth = reduceSessionEvent(boot.state, {
      type: 'AUTH_RESOLVED',
      expectedEpoch: epoch1,
      authStatus: 'authenticated',
      authUserId: 42,
      latestSaved: { status: 'ok', doc: saved },
      nowWallMs: 1_000_000 + SKETCH_IDLE_TIMEOUT_MS + 2000,
    });
    assert.equal(expiredAuth.state.phase.kind, 'awaiting_choice');

    // 若 checking_auth 期间用户已点清场（epoch 递增），迟到鉴权回调必须被完全忽略
    const cleared = reduceSessionEvent(boot.state, {
      type: 'CONFIRM_CLEAR_SCREEN',
      scope: 'all_storage',
      latestSaved: { status: 'ok', doc: saved },
      alsoLogout: false,
      authStatus: 'authenticated',
      authUserId: 42,
      nextSessionId: () => 'sks_after_clear',
      nowWallMs: 1_000_000 + SKETCH_IDLE_TIMEOUT_MS - 500,
    });
    assert.equal(cleared.state.phase.kind, 'ready');
    assert.ok(cleared.state.phase.epoch > epoch1);

    const staleAuth = reduceSessionEvent(cleared.state, {
      type: 'AUTH_RESOLVED',
      expectedEpoch: epoch1,
      authStatus: 'authenticated',
      authUserId: 42,
      latestSaved: { status: 'ok', doc: saved },
      nowWallMs: 1_000_000 + SKETCH_IDLE_TIMEOUT_MS - 400,
    });
    assert.equal(staleAuth.state, cleared.state);
    assert.equal(staleAuth.effects.length, 0);
  });

  it('3. 单标签页自删清空后重置 hasOwnedLocalRecord=false；后台窗 A 遇 B 新建清场前触发分流确认', () => {
    const identity = resolveTabSessionIdentity({
      navType: 'navigate',
      navEntryName: 'http://localhost/sketch',
      storedTabId: null,
      inMemoryTabId: null,
      nextSessionId: () => 'sks_tabA0001',
    });
    const boot = initSketchSession({
      identity,
      savedResult: { status: 'empty' },
      authStatus: 'authenticated',
      authUserId: 10,
      nowWallMs: 2_000_000,
    });
    assert.equal(boot.state.hasOwnedLocalRecord, false);

    // A 写入后 hasOwnedLocalRecord=true；随后自删清空成功，必须归回 false
    const afterWrite = reduceSessionEvent(boot.state, {
      type: 'STORAGE_WRITE_RESULT',
      ok: true,
      wasRemoval: false,
    });
    assert.equal(afterWrite.state.hasOwnedLocalRecord, true);

    const afterSelfRemove = reduceSessionEvent(afterWrite.state, {
      type: 'STORAGE_WRITE_RESULT',
      ok: true,
      wasRemoval: true,
    });
    assert.equal(afterSelfRemove.state.hasOwnedLocalRecord, false);
    assert.equal(afterSelfRemove.state.saveState, 'clean');

    // 若此时另一窗口 B 新建了草稿，A 点“结束会议 / 清空大屏”前必须进入 has_other_session 分流
    const docB = makeDoc({ sessionId: 'sks_tabB0002' });
    const reqClear = reduceSessionEvent(afterWrite.state, {
      type: 'REQUEST_CLEAR_SCREEN',
      latestSaved: { status: 'ok', doc: docB },
    });
    assert.equal(reqClear.state.clearConfirmMode, 'has_other_session');

    // 选择仅清空本窗口：绝不发 remove_storage 指令
    const clearTabOnly = reduceSessionEvent(reqClear.state, {
      type: 'CONFIRM_CLEAR_SCREEN',
      scope: 'this_tab_only',
      latestSaved: { status: 'ok', doc: docB },
      alsoLogout: false,
      authStatus: 'authenticated',
      authUserId: 10,
      nextSessionId: () => 'sks_tabA_fresh',
      nowWallMs: 2_100_000,
    });
    assert.equal(
      clearTabOnly.effects.some((e) => e.type === 'remove_storage'),
      false,
    );
    assert.equal(
      clearTabOnly.effects.some((e) => e.type === 'discard_pending_slash'),
      true,
    );
  });

  it('4. 全态墙钟 30 分钟空闲确认（含 awaiting_choice 与系统时钟回拨）与点继续保留原冻结态', () => {
    const boot = initSketchSession({
      identity: resolveTabSessionIdentity({
        navType: 'navigate',
        navEntryName: 'http://localhost/sketch',
        storedTabId: 'sks_orig0001',
        inMemoryTabId: null,
        nextSessionId: () => 'sks_new_tab',
      }),
      savedResult: { status: 'ok', doc: makeDoc() },
      authStatus: 'unauthenticated',
      authUserId: null,
      nowWallMs: 5_000_000,
    });
    assert.equal(boot.state.phase.kind, 'awaiting_choice');

    // awaiting_choice 态落笔后待机唤醒 31 分钟，触发空闲遮罩
    const edited = reduceSessionEvent(boot.state, {
      type: 'USER_EDIT',
      nowWallMs: 5_001_000,
    });
    const idleTriggered = reduceSessionEvent(edited.state, {
      type: 'CHECK_IDLE',
      nowWallMs: 5_001_000 + SKETCH_IDLE_TIMEOUT_MS + 60_000,
      isVisibleNonEmptyOrLoggedIn: true,
    });
    assert.equal(idleTriggered.state.idlePromptOpen, true);

    // 点继续本场会议：关闭遮罩但原样保留 awaiting_choice 与写入冻结
    const continued = reduceSessionEvent(idleTriggered.state, {
      type: 'IDLE_CONTINUE',
      nowWallMs: 5_001_000 + SKETCH_IDLE_TIMEOUT_MS + 65_000,
    });
    assert.equal(continued.state.idlePromptOpen, false);
    assert.equal(continued.state.phase.kind, 'awaiting_choice');
    assert.equal(continued.state.phase.epoch, edited.state.phase.epoch);

    // 系统墙钟回拨 > 60s 同样保守触发一次空闲确认
    const clockJumpBack = reduceSessionEvent(continued.state, {
      type: 'CHECK_IDLE',
      nowWallMs: continued.state.lastActivityWallMs - 120_000,
      isVisibleNonEmptyOrLoggedIn: true,
    });
    assert.equal(clockJumpBack.state.idlePromptOpen, true);
  });

  it('5. 横幅恢复 vs 覆盖保留与 501ms 挂起首笔交错语义 + sessionOwnerId 迁移表', () => {
    const boot = initSketchSession({
      identity: resolveTabSessionIdentity({
        navType: 'navigate',
        navEntryName: 'http://localhost/sketch',
        storedTabId: null,
        inMemoryTabId: null,
        nextSessionId: () => 'sks_tab_x',
      }),
      savedResult: { status: 'ok', doc: makeDoc() },
      authStatus: 'unauthenticated',
      authUserId: null,
      nowWallMs: 1_200_000,
    });

    // 非 ready 态下账号登录：仅改内存，绝不标 dirty
    const loginWhileAwaiting = reduceSessionEvent(boot.state, {
      type: 'ACCOUNT_CHANGED',
      prevOwnerId: null,
      nextAuthStatus: 'authenticated',
      nextUserId: 99,
      isDocEmpty: false,
    });
    assert.deepEqual(loginWhileAwaiting.effects, [
      { type: 'update_doc_owner', ownerId: 99, markDirty: false },
    ]);
    assert.equal(loginWhileAwaiting.state.saveState, 'clean');

    // 恢复旧稿必须发 discard_pending_slash，防止挂起首笔异步写入恢复后的旧稿
    const restored = reduceSessionEvent(boot.state, {
      type: 'BANNER_RESTORE_REMOTE',
      latestSaved: { status: 'ok', doc: makeDoc() },
      authStatus: 'authenticated',
      authUserId: 99,
      nowWallMs: 1_205_000,
    });
    assert.equal(restored.state.phase.kind, 'ready');
    assert.equal(restored.effects[0].type, 'discard_pending_slash');

    // 保留当前新稿并覆盖旧档必须发 flush_pending_slash 并换发全新 sessionId
    const kept = reduceSessionEvent(boot.state, {
      type: 'BANNER_KEEP_CURRENT_AND_OVERWRITE',
      isDocEmpty: false,
      nextSessionId: () => 'sks_tab_kept',
      nowWallMs: 1_206_000,
    });
    assert.equal(kept.state.phase.kind, 'ready');
    assert.equal(kept.state.tabSessionId, 'sks_tab_kept');
    assert.equal(kept.effects[0].type, 'flush_pending_slash');

    // ready 态下退出登录：owner 迁移为 null 且标 dirty
    const logoutInReady = reduceSessionEvent(restored.state, {
      type: 'ACCOUNT_CHANGED',
      prevOwnerId: 99,
      nextAuthStatus: 'unauthenticated',
      nextUserId: null,
      isDocEmpty: false,
    });
    assert.deepEqual(logoutInReady.effects, [
      { type: 'update_doc_owner', ownerId: null, markDirty: true },
    ]);
    assert.equal(logoutInReady.state.saveState, 'dirty');
  });

  it('6. beforeunload 动态注册边界 + finalizeBeforeLeave（leave 拦截失败/冲突、convert 无条件放行）', () => {
    const boot = initSketchSession({
      identity: resolveTabSessionIdentity({
        navType: 'navigate',
        navEntryName: 'http://localhost/sketch',
        storedTabId: null,
        inMemoryTabId: null,
        nextSessionId: () => 'sks_tab_clean',
      }),
      savedResult: { status: 'empty' },
      authStatus: 'authenticated',
      authUserId: 5,
      nowWallMs: 3_000_000,
    });
    // 正常已落盘态绝不注册 beforeunload
    const savedState = reduceSessionEvent(boot.state, {
      type: 'STORAGE_WRITE_RESULT',
      ok: true,
      wasRemoval: false,
    }).state;
    assert.equal(shouldRegisterBeforeUnload(savedState), false);

    // 写入失败态必须注册 beforeunload，且 leave 被拦截
    const failedState = reduceSessionEvent(savedState, {
      type: 'STORAGE_WRITE_RESULT',
      ok: false,
      reason: 'quota_exceeded',
    }).state;
    assert.equal(shouldRegisterBeforeUnload(failedState), true);
    const leaveBlocked = evaluateLeaveAttempt(failedState, 'leave', 'failed');
    assert.equal(leaveBlocked.allow, false);
    assert.equal(leaveBlocked.blockReason, 'save_failed');

    // 离页首次同步写盘发现跨窗接管：拦截并切 takeover
    const conflictLeave = evaluateLeaveAttempt(
      savedState,
      'leave',
      'conflict_takeover',
      makeDoc({ sessionId: 'sks_other' }),
    );
    assert.equal(conflictLeave.allow, false);
    assert.equal(conflictLeave.blockReason, 'conflict_takeover');
    assert.equal(conflictLeave.nextState.phase.kind, 'awaiting_choice');

    // 转正成功（reason='convert'）即使在非 ready 态也无条件放行跳转
    const convertAllow = evaluateLeaveAttempt(conflictLeave.nextState, 'convert', 'not_needed');
    assert.equal(convertAllow.allow, true);
  });

  it('7. 本地质检 High-2/High-3：未决策态仅有挂起首笔（isDocEmpty=true, hasPendingSlash=true）时保留新稿发 write_storage 且离页受拦截', () => {
    const boot = initSketchSession({
      identity: resolveTabSessionIdentity({
        navType: 'navigate',
        navEntryName: 'http://localhost/sketch',
        storedTabId: null,
        inMemoryTabId: null,
        nextSessionId: () => 'sks_pend_tab',
      }),
      savedResult: { status: 'ok', doc: makeDoc() },
      authStatus: 'unauthenticated',
      authUserId: null,
      nowWallMs: 4_000_000,
    });
    assert.equal(boot.state.phase.kind, 'awaiting_choice');
    assert.equal(boot.state.hasUserEdits, false);

    // 仅有一笔挂起斜杠时：注册 beforeunload 且离页被拦截
    assert.equal(shouldRegisterBeforeUnload(boot.state, true), true);
    const leavePending = evaluateLeaveAttempt(boot.state, 'leave', 'not_needed', undefined, true);
    assert.equal(leavePending.allow, false);
    assert.equal(leavePending.blockReason, 'uncommitted_edits');

    // 点「保留当前新稿并覆盖旧档」时：不得发 remove_storage，必须发 flush_pending_slash + write_storage
    const keptPending = reduceSessionEvent(boot.state, {
      type: 'BANNER_KEEP_CURRENT_AND_OVERWRITE',
      isDocEmpty: true,
      hasPendingSlash: true,
      nextSessionId: () => 'sks_pend_kept',
      nowWallMs: 4_001_000,
    });
    assert.equal(keptPending.state.phase.kind, 'ready');
    assert.equal(keptPending.state.hasOwnedLocalRecord, true);
    assert.equal(keptPending.state.saveState, 'dirty');
    assert.equal(
      keptPending.effects.some((e) => e.type === 'remove_storage'),
      false,
    );
    assert.equal(
      keptPending.effects.some((e) => e.type === 'write_storage'),
      true,
    );
  });

  it('8. Codex R1：普通清场弹窗打开后若另一窗口接管存储，EXTERNAL_STORAGE_EVENT 与确认瞬间均升级为分流提示绝不误删', () => {
    const boot = initSketchSession({
      identity: resolveTabSessionIdentity({
        navType: 'navigate',
        navEntryName: 'http://localhost/sketch',
        storedTabId: null,
        inMemoryTabId: null,
        nextSessionId: () => 'sks_tabA_clr',
      }),
      savedResult: { status: 'empty' },
      authStatus: 'authenticated',
      authUserId: 1,
      nowWallMs: 10_000,
    });
    const reqSelf = reduceSessionEvent(boot.state, {
      type: 'REQUEST_CLEAR_SCREEN',
      latestSaved: { status: 'empty' },
    });
    assert.equal(reqSelf.state.clearConfirmMode, 'self_only');

    // 弹窗打开期间另一窗口 B 写入，确认 owned_only 瞬间发现归属变化 → 升级为 has_other_session 且 0 副作用
    const docB = makeDoc({ sessionId: 'sks_tabB_new' });
    const blockedClear = reduceSessionEvent(reqSelf.state, {
      type: 'CONFIRM_CLEAR_SCREEN',
      scope: 'owned_only',
      latestSaved: { status: 'ok', doc: docB },
      alsoLogout: false,
      authStatus: 'authenticated',
      authUserId: 1,
      nowWallMs: 12_000,
    });
    assert.equal(blockedClear.state.clearConfirmMode, 'has_other_session');
    assert.equal(blockedClear.effects.length, 0);

    // 正常归属本窗的 owned_only 清场使用 explicitForce: false 并携带原 tabSessionId
    const safeClear = reduceSessionEvent(reqSelf.state, {
      type: 'CONFIRM_CLEAR_SCREEN',
      scope: 'owned_only',
      latestSaved: { status: 'ok', doc: makeDoc({ sessionId: 'sks_tabA_clr' }) },
      alsoLogout: true,
      authStatus: 'authenticated',
      authUserId: 1,
      nextSessionId: () => 'sks_tabA_next',
      nowWallMs: 13_000,
    });
    assert.ok(
      safeClear.effects.some(
        (e) =>
          e.type === 'remove_storage' &&
          e.explicitForce === false &&
          e.expectedSessionId === 'sks_tabA_clr',
      ),
    );
    assert.ok(safeClear.effects.some((e) => e.type === 'clear_forms'));
  });

  it('9. Codex R3 & R7：checking_auth 期间有新编辑后鉴权完成先迁移归属；旧档已删时点恢复绝不清空用户新稿', () => {
    const saved = makeDoc({ sessionOwnerId: 8, updatedAt: 1_000_000 });
    const boot = initSketchSession({
      identity: resolveTabSessionIdentity({
        navType: 'reload',
        navEntryName: 'http://localhost/sketch',
        storedTabId: 'sks_orig0001',
        inMemoryTabId: null,
      }),
      savedResult: { status: 'ok', doc: saved },
      authStatus: 'loading',
      authUserId: null,
      nowWallMs: 1_010_000,
    });
    assert.equal(boot.state.phase.kind, 'checking_auth');
    const edited = reduceSessionEvent(boot.state, { type: 'USER_EDIT', nowWallMs: 1_011_000 });

    // (a) 存档在鉴权期间被删：先 update_doc_owner 再 write_storage
    const resolvedEmpty = reduceSessionEvent(edited.state, {
      type: 'AUTH_RESOLVED',
      expectedEpoch: edited.state.phase.epoch,
      authStatus: 'authenticated',
      authUserId: 8,
      latestSaved: { status: 'empty' },
      nowWallMs: 1_012_000,
    });
    assert.equal(resolvedEmpty.state.phase.kind, 'ready');
    assert.equal(resolvedEmpty.effects[0].type, 'update_doc_owner');
    assert.deepEqual(resolvedEmpty.effects[0], {
      type: 'update_doc_owner',
      ownerId: 8,
      markDirty: false,
    });
    assert.equal(resolvedEmpty.effects[1].type, 'write_storage');

    // (b) 存档仍在但有新编辑：进 awaiting_choice 且先迁移内存归属
    const resolvedAwaiting = reduceSessionEvent(edited.state, {
      type: 'AUTH_RESOLVED',
      expectedEpoch: edited.state.phase.epoch,
      authStatus: 'authenticated',
      authUserId: 8,
      latestSaved: { status: 'ok', doc: saved },
      nowWallMs: 1_012_000,
    });
    assert.equal(resolvedAwaiting.state.phase.kind, 'awaiting_choice');
    assert.deepEqual(resolvedAwaiting.effects, [
      { type: 'update_doc_owner', ownerId: 8, markDirty: false },
    ]);

    // (c) R7：awaiting_choice 下旧档被删除后点击恢复，绝不发 reset_blank_doc 或 discard_pending_slash
    const restoreMissing = reduceSessionEvent(resolvedAwaiting.state, {
      type: 'BANNER_RESTORE_REMOTE',
      latestSaved: { status: 'empty' },
      authStatus: 'authenticated',
      authUserId: 8,
      nowWallMs: 1_013_000,
    });
    assert.equal(restoreMissing.effects.length, 0);
    assert.equal(restoreMissing.state.hasUserEdits, true);
    assert.ok(restoreMissing.state.corruptNotice);
  });

  it('10. Codex R8 & R13：先前 failed 后离页重试成功应放行；超 30 分钟后首次操作前先触发空闲确认不覆写时间戳', () => {
    const boot = initSketchSession({
      identity: resolveTabSessionIdentity({
        navType: 'navigate',
        navEntryName: 'http://localhost/sketch',
        storedTabId: null,
        inMemoryTabId: null,
        nextSessionId: () => 'sks_r8_r13',
      }),
      savedResult: { status: 'empty' },
      authStatus: 'authenticated',
      authUserId: 3,
      nowWallMs: 500_000,
    });
    const failed = reduceSessionEvent(boot.state, {
      type: 'STORAGE_WRITE_RESULT',
      ok: false,
      reason: 'storage_error',
    }).state;
    assert.equal(failed.saveState, 'failed');

    // R8：离页重试实际成功（flushOutcome='ok'）必须放行且清除 failed
    const leaveOk = evaluateLeaveAttempt(failed, 'leave', 'ok');
    assert.equal(leaveOk.allow, true);
    assert.equal(leaveOk.nextState.saveState, 'saved');

    // R13：31 分钟后的首次 USER_ACTIVITY / isIdleTimeoutDue 必须先开遮罩，不刷新 lastActivityWallMs
    const later = 500_000 + SKETCH_IDLE_TIMEOUT_MS + 60_000;
    assert.equal(isIdleTimeoutDue(boot.state, later, true), true);
    const actLate = reduceSessionEvent(boot.state, {
      type: 'USER_ACTIVITY',
      nowWallMs: later,
      isVisibleNonEmptyOrLoggedIn: true,
    });
    assert.equal(actLate.state.idlePromptOpen, true);
    assert.equal(actLate.state.lastActivityWallMs, 500_000);

    // 二审 R5：idlePromptOpen 已打开时，后续 USER_EDIT / USER_ACTIVITY 均被彻底冻结，绝不刷新时间戳
    const frozenEdit = reduceSessionEvent(actLate.state, {
      type: 'USER_EDIT',
      nowWallMs: later + 1000,
      isVisibleNonEmptyOrLoggedIn: false,
    });
    assert.equal(frozenEdit.state, actLate.state);
    assert.equal(frozenEdit.state.lastActivityWallMs, 500_000);
  });

  it('11. Codex 二审 R1/R2/R4：同标签超时旧稿普通清场必发强制执行删除；删除失败保留重试上下文并拦截离页；清场复位 converting', () => {
    const expiredDoc = makeDoc({ sessionId: 'sks_same_exp', updatedAt: 1_000 });
    const boot = initSketchSession({
      identity: resolveTabSessionIdentity({
        navType: 'reload',
        navEntryName: 'http://localhost/sketch',
        storedTabId: 'sks_same_exp',
        inMemoryTabId: null,
      }),
      savedResult: { status: 'ok', doc: expiredDoc },
      authStatus: 'authenticated',
      authUserId: 1,
      nowWallMs: 1_000 + SKETCH_IDLE_TIMEOUT_MS + 60_000,
    });
    assert.equal(boot.state.phase.kind, 'awaiting_choice');
    assert.equal(boot.state.hasOwnedLocalRecord, false);

    // 模拟处于 converting 时触发普通清场（owned_only）
    const convertingState = reduceSessionEvent(boot.state, { type: 'CONVERT_START' }).state;
    assert.equal(convertingState.converting, true);

    const cleared = reduceSessionEvent(convertingState, {
      type: 'CONFIRM_CLEAR_SCREEN',
      scope: 'owned_only',
      latestSaved: { status: 'ok', doc: expiredDoc },
      alsoLogout: false,
      authStatus: 'authenticated',
      authUserId: 1,
      nextSessionId: () => 'sks_same_new',
      nowWallMs: 1_000 + SKETCH_IDLE_TIMEOUT_MS + 65_000,
    });
    // R4：清场必复位 converting=false
    assert.equal(cleared.state.converting, false);
    // R1：虽 hasOwnedLocalRecord=false，因 sessionId 匹配仍发 forceExecuteRemoval:true 的归属校验删除
    assert.ok(
      cleared.effects.some(
        (e) =>
          e.type === 'remove_storage' &&
          e.explicitForce === false &&
          e.expectedSessionId === 'sks_same_exp' &&
          e.forceExecuteRemoval === true,
      ),
    );
    assert.ok(cleared.state.pendingClearRemoval);
    assert.equal(cleared.state.pendingClearRemoval.expectedSessionId, 'sks_same_exp');

    // R2：若删除失败，保留 pendingClearRemoval 重试上下文且离页绝不误判为成功放行
    const failedDel = reduceSessionEvent(cleared.state, {
      type: 'STORAGE_WRITE_RESULT',
      ok: false,
      wasRemoval: true,
      reason: 'storage_error',
    }).state;
    assert.equal(failedDel.saveState, 'failed');
    assert.equal(failedDel.pendingClearRemoval?.expectedSessionId, 'sks_same_exp');
    const leaveBlocked = evaluateLeaveAttempt(failedDel, 'leave', 'failed');
    assert.equal(leaveBlocked.allow, false);
    assert.equal(leaveBlocked.blockReason, 'save_failed');

    // 重试删除成功后清除 pendingClearRemoval 并收敛为 clean 放行
    const leaveRecovered = evaluateLeaveAttempt(failedDel, 'leave', 'ok');
    assert.equal(leaveRecovered.allow, true);
    assert.equal(leaveRecovered.nextState.pendingClearRemoval, null);
    assert.equal(leaveRecovered.nextState.saveState, 'clean');
  });

  it('12. Codex 二审 R3：checking_auth 期间存在挂起首笔（hasPendingInput=true）时鉴权完成不得自动覆盖丢笔', () => {
    const saved = makeDoc({ sessionId: 'sks_auth_p', sessionOwnerId: 12, updatedAt: 2_000_000 });
    const boot = initSketchSession({
      identity: resolveTabSessionIdentity({
        navType: 'reload',
        navEntryName: 'http://localhost/sketch',
        storedTabId: 'sks_auth_p',
        inMemoryTabId: null,
      }),
      savedResult: { status: 'ok', doc: saved },
      authStatus: 'loading',
      authUserId: null,
      nowWallMs: 2_010_000,
    });
    assert.equal(boot.state.phase.kind, 'checking_auth');

    const resolvedWithPending = reduceSessionEvent(boot.state, {
      type: 'AUTH_RESOLVED',
      expectedEpoch: boot.state.phase.epoch,
      authStatus: 'authenticated',
      authUserId: 12,
      latestSaved: { status: 'ok', doc: saved },
      nowWallMs: 2_011_000,
      hasPendingInput: true,
    });
    assert.equal(resolvedWithPending.state.phase.kind, 'awaiting_choice');
    assert.equal(
      resolvedWithPending.effects.some((e) => e.type === 'replace_doc'),
      false,
    );
    assert.deepEqual(resolvedWithPending.effects, [
      { type: 'update_doc_owner', ownerId: 12, markDirty: false },
    ]);
  });

  it('13. Claude 终审 R1/R2/R3/R4/R5/R6：损坏存档显式覆盖闭环、远端已删幂等清场与迟到转正回调防护', () => {
    // R1 + R3 + R6：损坏/高版本存档 → 绘制 → 写入遇 corrupt_storage → 进 awaiting_choice('corrupt') → 显式覆盖恢复 ready 且清空 corruptNotice
    const bootCorrupt = initSketchSession({
      identity: resolveTabSessionIdentity({
        navType: 'navigate',
        navEntryName: 'http://localhost/sketch',
        storedTabId: null,
        inMemoryTabId: null,
        nextSessionId: () => 'sks_corrupt_1',
      }),
      savedResult: { status: 'corrupt', reason: 'unsupported_version' },
      authStatus: 'unauthenticated',
      authUserId: null,
      nowWallMs: 3_000_000,
    });
    assert.equal(bootCorrupt.state.phase.kind, 'ready');
    assert.ok(bootCorrupt.state.corruptNotice?.includes('更高版本'));

    const edited = reduceSessionEvent(bootCorrupt.state, {
      type: 'USER_EDIT',
      nowWallMs: 3_001_000,
      isVisibleNonEmptyOrLoggedIn: true,
    }).state;
    const writeBlocked = reduceSessionEvent(edited, {
      type: 'STORAGE_WRITE_RESULT',
      ok: false,
      reason: 'corrupt_storage',
    }).state;
    assert.equal(writeBlocked.phase.kind, 'awaiting_choice');
    if (writeBlocked.phase.kind === 'awaiting_choice') {
      assert.equal(writeBlocked.phase.reason, 'corrupt');
    }

    const kept = reduceSessionEvent(writeBlocked, {
      type: 'BANNER_KEEP_CURRENT_AND_OVERWRITE',
      isDocEmpty: false,
      nowWallMs: 3_002_000,
      nextSessionId: () => 'sks_corrupt_2',
    });
    assert.equal(kept.state.phase.kind, 'ready');
    assert.equal(kept.state.corruptNotice, null);
    assert.ok(kept.effects.some((e) => e.type === 'write_storage' && e.explicitForce === true));

    // R2 + R5：远端已删后本窗清场按幂等成功收敛；若清场重试前已有新编辑则保留 dirty 不误标 clean
    const delIdempotent = reduceSessionEvent(
      { ...kept.state, hasUserEdits: false, pendingClearRemoval: { scope: 'owned_only', expectedSessionId: 'sks_old', hadOwnedRecord: true } },
      { type: 'STORAGE_WRITE_RESULT', ok: false, wasRemoval: true, reason: 'conflict_deleted_remotely' },
    ).state;
    assert.equal(delIdempotent.phase.kind, 'ready');
    assert.equal(delIdempotent.saveState, 'clean');
    assert.equal(delIdempotent.pendingClearRemoval, null);

    const delWithNewEdits = reduceSessionEvent(
      { ...kept.state, hasUserEdits: true, pendingClearRemoval: { scope: 'owned_only', expectedSessionId: 'sks_old', hadOwnedRecord: true } },
      { type: 'STORAGE_WRITE_RESULT', ok: true, wasRemoval: true },
    ).state;
    assert.equal(delWithNewEdits.saveState, 'dirty');
    assert.equal(delWithNewEdits.pendingClearRemoval, null);

    // R4：转正在途 → 清场（epoch 递增、converting=false）→ 迟到的 CONVERT_SUCCESS 被状态机直接忽略
    const converting = reduceSessionEvent(kept.state, { type: 'CONVERT_START' }).state;
    const oldEpoch = converting.phase.epoch;
    const cleared = reduceSessionEvent(converting, {
      type: 'CONFIRM_CLEAR_SCREEN',
      scope: 'owned_only',
      latestSaved: { status: 'empty' },
      alsoLogout: false,
      authStatus: 'authenticated',
      authUserId: 1,
      nextSessionId: () => 'sks_after_clear',
      nowWallMs: 3_005_000,
    }).state;
    const lateConvert = reduceSessionEvent(cleared, {
      type: 'CONVERT_SUCCESS',
      canvasId: 99,
      expectedEpoch: oldEpoch,
    });
    assert.equal(lateConvert.state.convertedBannerCanvasId, null);
    assert.equal(lateConvert.effects.length, 0);
  });
});
