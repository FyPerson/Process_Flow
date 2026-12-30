// /sketch 会议室大屏共享设备会话状态机（纯函数 Reducer，零 React 依赖）
// 严格对齐 docs/规划/触控手绘白板/方案_20261229_v0.6.md §3.5 & §6 P2

import type { SketchDocument } from '../../types/sketch.ts';
import { newSketchSessionId } from '../../utils/ids.ts';
import { isValidSessionId, type ReadSketchResult } from './persistence.ts';

export const SKETCH_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
export const CLOCK_BACKWARD_TOLERANCE_MS = 60 * 1000;

export type SketchAuthStatus = 'loading' | 'unauthenticated' | 'authenticated' | 'guest';

export type SessionPhase =
  | { kind: 'checking_auth'; epoch: number }
  | { kind: 'awaiting_choice'; reason: 'old_draft' | 'takeover' | 'corrupt'; epoch: number }
  | { kind: 'ready'; epoch: number };

function formatCorruptNotice(reason: string): string {
  if (reason === 'unsupported_version') {
    return '检测到更高版本或不兼容的本地白板存档，已为你开启空白画布并暂停自动覆盖。';
  }
  if (reason === 'storage_read_error') {
    return '本地存储读取异常，已为你开启空白画布并暂停自动覆盖以保护已有数据。';
  }
  return '检测到本地旧白板草稿已损坏，已为你开启空白画布并暂停自动覆盖。';
}

export type SaveState = 'clean' | 'dirty' | 'saving' | 'saved' | 'failed';

export type ClearConfirmMode = 'none' | 'self_only' | 'has_other_session';

export interface PendingClearRemoval {
  scope: 'owned_only' | 'all_storage';
  expectedSessionId: string;
  hadOwnedRecord: boolean;
}

export interface SketchSessionState {
  phase: SessionPhase;
  tabSessionId: string;
  isConfirmedSameTab: boolean;
  hasOwnedLocalRecord: boolean;
  hasUserEdits: boolean;
  saveState: SaveState;
  pendingClearRemoval: PendingClearRemoval | null;
  corruptNotice: string | null;
  convertedBannerCanvasId: number | null;
  idlePromptOpen: boolean;
  lastActivityWallMs: number;
  converting: boolean;
  remoteDraftPreview: SketchDocument | null;
  clearConfirmMode: ClearConfirmMode;
}

export type SessionEffect =
  | { type: 'persist_tab_session_id'; sessionId: string }
  | { type: 'replace_doc'; doc: SketchDocument }
  | { type: 'reset_blank_doc'; sessionId: string; ownerId: number | null }
  | { type: 'flush_pending_slash' }
  | { type: 'discard_pending_slash' }
  | { type: 'write_storage'; explicitForce: boolean }
  | {
      type: 'remove_storage';
      explicitForce: boolean;
      expectedSessionId?: string;
      hadOwnedRecord?: boolean;
      forceExecuteRemoval?: boolean;
    }
  | { type: 'update_doc_owner'; ownerId: number | null; markDirty: boolean }
  | { type: 'update_doc_session_id'; sessionId: string }
  | { type: 'clear_forms' }
  | { type: 'logout' }
  | { type: 'allow_leave'; target?: string }
  | { type: 'block_leave'; reason: 'save_failed' | 'conflict_takeover' | 'uncommitted_edits' };

export interface SessionTransition {
  state: SketchSessionState;
  effects: SessionEffect[];
}

export interface TabIdentityInput {
  navType: string;
  navEntryName?: string | null;
  storedTabId: string | null;
  inMemoryTabId: string | null;
  nextSessionId?: () => string;
}

export interface TabIdentityResult {
  tabSessionId: string;
  isConfirmedSameTab: boolean;
  nextInMemoryTabId: string;
  shouldPersistTabId: boolean;
}

/** 解析导航条目 URL 的规范 pathname（尾斜杠归一） */
export function parseNavigationPathname(url: string | null | undefined): string | null {
  if (!url || typeof url !== 'string' || url.trim() === '') return null;
  try {
    const parsed = new URL(url, 'http://localhost');
    const raw = parsed.pathname || '/';
    return raw.length > 1 && raw.endsWith('/') ? raw.slice(0, -1) : raw;
  } catch {
    return null;
  }
}

/**
 * 独占会话双凭证裁定（§3.5 第 1 条 + Claude R2 闭环）：
 * 仅允许以下两种确证原标签页的情形沿用旧 sessionId：
 * 1. 文档本身在 `/sketch` 路径被刷新（navType === 'reload' && pathname === '/sketch'）且 storedTabId 合法；
 * 2. 同 JS 运行时 SPA 切回（inMemoryTabId !== null && inMemoryTabId === storedTabId）。
 * 其余（含 `/` 复制标签页→F5→SPA 进 `/sketch`、直接复制 `/sketch` 标签页、window.open 新窗）一律换发全新 ID。
 */
export function resolveTabSessionIdentity(input: TabIdentityInput): TabIdentityResult {
  const makeId = input.nextSessionId ?? newSketchSessionId;
  const stored = isValidSessionId(input.storedTabId) ? input.storedTabId : null;
  const mem = isValidSessionId(input.inMemoryTabId) ? input.inMemoryTabId : null;

  if (input.navType === 'reload' && parseNavigationPathname(input.navEntryName) === '/sketch' && stored) {
    return {
      tabSessionId: stored,
      isConfirmedSameTab: true,
      nextInMemoryTabId: stored,
      shouldPersistTabId: false,
    };
  }

  if (mem !== null && stored !== null && mem === stored) {
    return {
      tabSessionId: stored,
      isConfirmedSameTab: true,
      nextInMemoryTabId: stored,
      shouldPersistTabId: false,
    };
  }

  const freshId = makeId();
  return {
    tabSessionId: freshId,
    isConfirmedSameTab: false,
    nextInMemoryTabId: freshId,
    shouldPersistTabId: true,
  };
}

function isWithinResumeWindow(updatedAt: number, nowWallMs: number): boolean {
  const elapsed = nowWallMs - updatedAt;
  return elapsed <= SKETCH_IDLE_TIMEOUT_MS && elapsed >= -CLOCK_BACKWARD_TOLERANCE_MS;
}

function isOwnerMatching(
  savedOwnerId: number | null,
  authStatus: SketchAuthStatus,
  authUserId: number | null,
): boolean {
  if (savedOwnerId === null) return true;
  return authStatus === 'authenticated' && authUserId !== null && savedOwnerId === authUserId;
}

export interface InitSketchSessionInput {
  identity: TabIdentityResult;
  savedResult: ReadSketchResult;
  authStatus: SketchAuthStatus;
  authUserId: number | null;
  nowWallMs: number;
}

/** 挂载恢复决策（严格先读后写） */
export function initSketchSession(input: InitSketchSessionInput): SessionTransition {
  const { identity, savedResult, authStatus, authUserId, nowWallMs } = input;
  const effects: SessionEffect[] = [];
  if (identity.shouldPersistTabId) {
    effects.push({ type: 'persist_tab_session_id', sessionId: identity.tabSessionId });
  }

  const baseState: SketchSessionState = {
    phase: { kind: 'ready', epoch: 1 },
    tabSessionId: identity.tabSessionId,
    isConfirmedSameTab: identity.isConfirmedSameTab,
    hasOwnedLocalRecord: false,
    hasUserEdits: false,
    saveState: 'clean',
    pendingClearRemoval: null,
    corruptNotice: null,
    convertedBannerCanvasId: null,
    idlePromptOpen: false,
    lastActivityWallMs: nowWallMs,
    converting: false,
    remoteDraftPreview: null,
    clearConfirmMode: 'none',
  };

  if (savedResult.status === 'empty') {
    return { state: baseState, effects };
  }

  if (savedResult.status === 'corrupt') {
    return {
      state: {
        ...baseState,
        corruptNotice: formatCorruptNotice(savedResult.reason),
      },
      effects,
    };
  }

  const saved = savedResult.doc;
  const canConsiderAutoRestore =
    identity.isConfirmedSameTab &&
    saved.sessionId === identity.tabSessionId &&
    isWithinResumeWindow(saved.updatedAt, nowWallMs);

  if (canConsiderAutoRestore) {
    if (isOwnerMatching(saved.sessionOwnerId, authStatus, authUserId)) {
      effects.push({ type: 'replace_doc', doc: saved });
      return {
        state: {
          ...baseState,
          phase: { kind: 'ready', epoch: 1 },
          hasOwnedLocalRecord: true,
          saveState: 'saved',
          convertedBannerCanvasId: saved.convertedCanvasId ?? null,
        },
        effects,
      };
    }

    if (saved.sessionOwnerId !== null && authStatus === 'loading') {
      return {
        state: {
          ...baseState,
          phase: { kind: 'checking_auth', epoch: 1 },
          remoteDraftPreview: saved,
        },
        effects,
      };
    }
  }

  return {
    state: {
      ...baseState,
      phase: { kind: 'awaiting_choice', reason: 'old_draft', epoch: 1 },
      remoteDraftPreview: saved,
    },
    effects,
  };
}

export type SessionEvent =
  | {
      type: 'AUTH_RESOLVED';
      expectedEpoch: number;
      authStatus: Exclude<SketchAuthStatus, 'loading'>;
      authUserId: number | null;
      latestSaved: ReadSketchResult;
      nowWallMs: number;
      /** 二审 R3：是否存在挂起首笔或在途绘制手势，若有则绝不自动覆盖丢弃 */
      hasPendingInput?: boolean;
    }
  | {
      type: 'USER_EDIT';
      nowWallMs: number;
      isVisibleNonEmptyOrLoggedIn?: boolean;
    }
  | {
      type: 'USER_ACTIVITY';
      nowWallMs: number;
      isVisibleNonEmptyOrLoggedIn?: boolean;
    }
  | {
      type: 'STORAGE_WRITE_RESULT';
      ok: boolean;
      wasRemoval?: boolean;
      reason?:
        | 'conflict_takeover'
        | 'conflict_deleted_remotely'
        | 'corrupt_storage'
        | 'invalid_document'
        | 'limit_exceeded'
        | 'quota_exceeded'
        | 'storage_error';
      remoteDoc?: SketchDocument;
    }
  | {
      type: 'EXTERNAL_STORAGE_EVENT';
      latestSaved: ReadSketchResult;
    }
  | {
      type: 'BANNER_RESTORE_REMOTE';
      latestSaved: ReadSketchResult;
      authStatus: SketchAuthStatus;
      authUserId: number | null;
      nowWallMs: number;
    }
  | {
      type: 'BANNER_KEEP_CURRENT_AND_OVERWRITE';
      isDocEmpty: boolean;
      hasPendingSlash?: boolean;
      nextSessionId?: () => string;
      nowWallMs: number;
    }
  | {
      type: 'ACCOUNT_CHANGED';
      prevOwnerId: number | null;
      nextAuthStatus: SketchAuthStatus;
      nextUserId: number | null;
      isDocEmpty: boolean;
    }
  | {
      type: 'CHECK_IDLE';
      nowWallMs: number;
      isVisibleNonEmptyOrLoggedIn: boolean;
    }
  | {
      type: 'IDLE_CONTINUE';
      nowWallMs: number;
    }
  | {
      type: 'REQUEST_CLEAR_SCREEN';
      latestSaved: ReadSketchResult;
    }
  | {
      type: 'CANCEL_CLEAR_SCREEN';
    }
  | {
      type: 'CONFIRM_CLEAR_SCREEN';
      scope: 'owned_only' | 'all_storage' | 'this_tab_only';
      latestSaved: ReadSketchResult;
      alsoLogout: boolean;
      authStatus: SketchAuthStatus;
      authUserId: number | null;
      nextSessionId?: () => string;
      nowWallMs: number;
    }
  | {
      type: 'CONVERT_START';
    }
  | {
      type: 'CONVERT_FAIL';
      expectedEpoch?: number;
    }
  | {
      type: 'CONVERT_SUCCESS';
      canvasId: number;
      expectedEpoch?: number;
    }
  | {
      type: 'DISMISS_CORRUPT_NOTICE';
    };

export function reduceSessionEvent(
  state: SketchSessionState,
  event: SessionEvent,
): SessionTransition {
  switch (event.type) {
    case 'AUTH_RESOLVED': {
      // 严守 epoch：若期间用户已清场/切态，过期鉴权回调一律丢弃
      if (state.phase.kind !== 'checking_auth' || state.phase.epoch !== event.expectedEpoch) {
        return { state, effects: [] };
      }
      const resolvedOwnerId =
        event.authStatus === 'authenticated' && event.authUserId !== null
          ? event.authUserId
          : null;

      if (event.latestSaved.status !== 'ok') {
        // R3 闭环：先迁移当前文档归属，再决定是否落盘，防止新稿按匿名归属写入
        const effects: SessionEffect[] = [
          { type: 'update_doc_owner', ownerId: resolvedOwnerId, markDirty: false },
        ];
        const nextSaveState: SaveState = state.hasUserEdits ? 'dirty' : 'clean';
        if (state.hasUserEdits) {
          effects.push({ type: 'write_storage', explicitForce: false });
        }
        return {
          state: {
            ...state,
            phase: { kind: 'ready', epoch: state.phase.epoch },
            hasOwnedLocalRecord: false,
            saveState: nextSaveState,
            corruptNotice:
              event.latestSaved.status === 'corrupt'
                ? formatCorruptNotice(event.latestSaved.reason)
                : state.corruptNotice,
            remoteDraftPreview: null,
          },
          effects,
        };
      }

      const saved = event.latestSaved.doc;
      const stillEligible =
        state.isConfirmedSameTab &&
        saved.sessionId === state.tabSessionId &&
        isWithinResumeWindow(saved.updatedAt, event.nowWallMs) &&
        isOwnerMatching(saved.sessionOwnerId, event.authStatus, event.authUserId);

      if (stillEligible && !state.hasUserEdits && !event.hasPendingInput) {
        return {
          state: {
            ...state,
            phase: { kind: 'ready', epoch: state.phase.epoch },
            hasOwnedLocalRecord: true,
            saveState: 'saved',
            convertedBannerCanvasId: saved.convertedCanvasId ?? null,
            remoteDraftPreview: null,
          },
          effects: [{ type: 'replace_doc', doc: saved }],
        };
      }

      // R3 闭环：存在新编辑或挂起首笔/在途手势时进 awaiting_choice 并先迁移内存归属（绝不静默丢笔）
      return {
        state: {
          ...state,
          phase: { kind: 'awaiting_choice', reason: 'old_draft', epoch: state.phase.epoch },
          remoteDraftPreview: saved,
        },
        effects: [{ type: 'update_doc_owner', ownerId: resolvedOwnerId, markDirty: false }],
      };
    }

    case 'USER_EDIT': {
      // 二审 R5 闭环：空闲确认遮罩已打开时彻底冻结文档编辑与时间戳刷新
      if (state.idlePromptOpen) {
        return { state, effects: [] };
      }
      // R13 闭环：更新活动时间前先按旧 lastActivityWallMs 核查 30 分钟空闲或时钟回拨
      const elapsed = event.nowWallMs - state.lastActivityWallMs;
      if (
        event.isVisibleNonEmptyOrLoggedIn &&
        (elapsed >= SKETCH_IDLE_TIMEOUT_MS || elapsed < -CLOCK_BACKWARD_TOLERANCE_MS)
      ) {
        return {
          state: {
            ...state,
            idlePromptOpen: true,
          },
          effects: [],
        };
      }
      return {
        state: {
          ...state,
          hasUserEdits: true,
          lastActivityWallMs: event.nowWallMs,
          saveState: state.phase.kind === 'ready' ? 'dirty' : state.saveState,
        },
        effects: [],
      };
    }

    case 'USER_ACTIVITY': {
      // 二审 R5 闭环：空闲确认遮罩已打开时拒绝刷新活动时间
      if (state.idlePromptOpen) {
        return { state, effects: [] };
      }
      // R13 闭环：指针按下等首次活动前先核查是否已超 30 分钟空闲，超限则先弹确认且不刷新活动时间
      const elapsed = event.nowWallMs - state.lastActivityWallMs;
      if (
        event.isVisibleNonEmptyOrLoggedIn &&
        (elapsed >= SKETCH_IDLE_TIMEOUT_MS || elapsed < -CLOCK_BACKWARD_TOLERANCE_MS)
      ) {
        return {
          state: {
            ...state,
            idlePromptOpen: true,
          },
          effects: [],
        };
      }
      return {
        state: {
          ...state,
          lastActivityWallMs: event.nowWallMs,
        },
        effects: [],
      };
    }

    case 'STORAGE_WRITE_RESULT': {
      // Claude R2 闭环：删除操作遇到 conflict_deleted_remotely 说明目标键已被清，按幂等成功收敛
      if (event.ok || (event.wasRemoval && event.reason === 'conflict_deleted_remotely')) {
        // Claude R5 闭环：清场重试成功后若用户已在新会话绘出内容，保留 dirty 等待落盘，不误标 clean
        const nextSaveState: SaveState = event.wasRemoval
          ? state.hasUserEdits
            ? 'dirty'
            : 'clean'
          : 'saved';
        return {
          state: {
            ...state,
            hasOwnedLocalRecord: event.wasRemoval ? false : true,
            saveState: nextSaveState,
            pendingClearRemoval: null,
          },
          effects: [],
        };
      }
      // Claude R1 闭环：普通写入遇损坏/不兼容版本旧档（非读取异常）时进入显式分流，允许用户保留当前新稿并覆盖旧档
      if (!event.wasRemoval && event.reason === 'corrupt_storage') {
        return {
          state: {
            ...state,
            phase: { kind: 'awaiting_choice', reason: 'corrupt', epoch: state.phase.epoch + 1 },
            saveState: 'failed',
            pendingClearRemoval: null,
            corruptNotice: null,
            remoteDraftPreview: null,
          },
          effects: [],
        };
      }
      if (event.reason === 'conflict_takeover' || event.reason === 'conflict_deleted_remotely') {
        const nextEpoch = state.phase.epoch + 1;
        // 若是清场删除时被另一窗口接管，切回分流提示并清空旧删除上下文，交由用户明确决断
        if (event.wasRemoval && state.pendingClearRemoval && event.reason === 'conflict_takeover') {
          return {
            state: {
              ...state,
              phase: { kind: 'awaiting_choice', reason: 'takeover', epoch: nextEpoch },
              saveState: 'failed',
              pendingClearRemoval: null,
              clearConfirmMode: 'has_other_session',
              remoteDraftPreview: event.remoteDoc ?? null,
            },
            effects: [],
          };
        }
        return {
          state: {
            ...state,
            phase: { kind: 'awaiting_choice', reason: 'takeover', epoch: nextEpoch },
            saveState: 'failed',
            pendingClearRemoval: null,
            remoteDraftPreview: event.remoteDoc ?? null,
          },
          effects: [],
        };
      }
      // 二审 R2 闭环：删除失败时保留 pendingClearRemoval 重试上下文与 failed 状态
      return {
        state: {
          ...state,
          saveState: 'failed',
        },
        effects: [],
      };
    }

    case 'EXTERNAL_STORAGE_EVENT': {
      // R1 闭环：若清场确认窗已打开且外部窗口接管了共享存储，实时升级为 has_other_session 分流提示
      const nextClearMode: ClearConfirmMode =
        state.clearConfirmMode !== 'none'
          ? event.latestSaved.status === 'ok' &&
            event.latestSaved.doc.sessionId !== state.tabSessionId
            ? 'has_other_session'
            : 'self_only'
          : 'none';

      if (state.phase.kind === 'ready') {
        if (
          event.latestSaved.status === 'ok' &&
          event.latestSaved.doc.sessionId !== state.tabSessionId
        ) {
          if (state.hasOwnedLocalRecord || state.hasUserEdits) {
            return {
              state: {
                ...state,
                clearConfirmMode: nextClearMode,
                pendingClearRemoval: null,
                phase: {
                  kind: 'awaiting_choice',
                  reason: 'takeover',
                  epoch: state.phase.epoch + 1,
                },
                remoteDraftPreview: event.latestSaved.doc,
              },
              effects: [],
            };
          }
          return {
            state: {
              ...state,
              clearConfirmMode: nextClearMode,
              pendingClearRemoval: null,
              phase: {
                kind: 'awaiting_choice',
                reason: 'old_draft',
                epoch: state.phase.epoch + 1,
              },
              remoteDraftPreview: event.latestSaved.doc,
            },
            effects: [],
          };
        }
        if (event.latestSaved.status === 'empty' && state.hasOwnedLocalRecord) {
          return {
            state: {
              ...state,
              clearConfirmMode: nextClearMode,
              pendingClearRemoval: null,
              phase: {
                kind: 'awaiting_choice',
                reason: 'takeover',
                epoch: state.phase.epoch + 1,
              },
              remoteDraftPreview: null,
            },
            effects: [],
          };
        }
        return {
          state:
            nextClearMode !== state.clearConfirmMode
              ? { ...state, clearConfirmMode: nextClearMode }
              : state,
          effects: [],
        };
      }

      if (state.phase.kind === 'awaiting_choice') {
        return {
          state: {
            ...state,
            clearConfirmMode: nextClearMode,
            remoteDraftPreview:
              event.latestSaved.status === 'ok' ? event.latestSaved.doc : null,
          },
          effects: [],
        };
      }

      return {
        state:
          nextClearMode !== state.clearConfirmMode
            ? { ...state, clearConfirmMode: nextClearMode }
            : state,
        effects: [],
      };
    }

    case 'BANNER_RESTORE_REMOTE': {
      // R7 闭环：若最新存档已不存在或已损坏，绝不误清用户已绘新稿、挂起首笔与历史栈，保留原稿并明示提示
      if (event.latestSaved.status !== 'ok') {
        return {
          state: {
            ...state,
            remoteDraftPreview: null,
            corruptNotice:
              event.latestSaved.status === 'corrupt'
                ? '旧存档已损坏无法恢复，当前画布新内容已为你保留，可点击「保留当前新稿」继续保存。'
                : '旧存档已被其他窗口删除，当前画布新内容已为你保留，可点击「保留当前新稿」继续保存。',
          },
          effects: [],
        };
      }
      const nextEpoch = state.phase.epoch + 1;
      const ownerId =
        event.authStatus === 'authenticated' && event.authUserId !== null
          ? event.authUserId
          : null;
      const adopted: SketchDocument = {
        ...event.latestSaved.doc,
        sessionId: state.tabSessionId,
        sessionOwnerId: ownerId,
        updatedAt: event.nowWallMs,
      };
      return {
        state: {
          ...state,
          phase: { kind: 'ready', epoch: nextEpoch },
          hasOwnedLocalRecord: true,
          hasUserEdits: false,
          saveState: 'dirty',
          corruptNotice: null,
          convertedBannerCanvasId: adopted.convertedCanvasId ?? null,
          remoteDraftPreview: null,
          lastActivityWallMs: event.nowWallMs,
        },
        effects: [
          { type: 'discard_pending_slash' },
          { type: 'replace_doc', doc: adopted },
          { type: 'write_storage', explicitForce: true },
        ],
      };
    }

    case 'BANNER_KEEP_CURRENT_AND_OVERWRITE': {
      const makeId = event.nextSessionId ?? newSketchSessionId;
      const freshId = makeId();
      const nextEpoch = state.phase.epoch + 1;
      // High-2 闭环：挂起首笔即将被 flush 落入文档，此时不可视为空气画布误删存储
      const effectiveEmpty = event.isDocEmpty && !event.hasPendingSlash;
      const effects: SessionEffect[] = [
        { type: 'flush_pending_slash' },
        { type: 'persist_tab_session_id', sessionId: freshId },
        { type: 'update_doc_session_id', sessionId: freshId },
        effectiveEmpty
          ? { type: 'remove_storage', explicitForce: true }
          : { type: 'write_storage', explicitForce: true },
      ];
      return {
        state: {
          ...state,
          phase: { kind: 'ready', epoch: nextEpoch },
          tabSessionId: freshId,
          isConfirmedSameTab: true,
          hasOwnedLocalRecord: !effectiveEmpty,
          hasUserEdits: state.hasUserEdits || Boolean(event.hasPendingSlash),
          saveState: effectiveEmpty ? 'clean' : 'dirty',
          pendingClearRemoval: null,
          corruptNotice: null,
          remoteDraftPreview: null,
          lastActivityWallMs: event.nowWallMs,
        },
        effects,
      };
    }

    case 'ACCOUNT_CHANGED': {
      if (event.nextAuthStatus === 'loading') {
        return { state, effects: [] };
      }
      const nextOwnerId =
        event.nextAuthStatus === 'authenticated' && event.nextUserId !== null
          ? event.nextUserId
          : null;
      if (event.prevOwnerId === nextOwnerId) {
        return { state, effects: [] };
      }
      // 仅在 ready 且画布非空时标 dirty 并允许写共享键；非 ready 态只改内存
      const shouldMarkDirty = state.phase.kind === 'ready' && !event.isDocEmpty;
      return {
        state: {
          ...state,
          saveState: shouldMarkDirty ? 'dirty' : state.saveState,
        },
        effects: [{ type: 'update_doc_owner', ownerId: nextOwnerId, markDirty: shouldMarkDirty }],
      };
    }

    case 'CHECK_IDLE': {
      if (state.idlePromptOpen || !event.isVisibleNonEmptyOrLoggedIn) {
        return { state, effects: [] };
      }
      const elapsed = event.nowWallMs - state.lastActivityWallMs;
      if (elapsed >= SKETCH_IDLE_TIMEOUT_MS || elapsed < -CLOCK_BACKWARD_TOLERANCE_MS) {
        return {
          state: {
            ...state,
            idlePromptOpen: true,
          },
          effects: [],
        };
      }
      return { state, effects: [] };
    }

    case 'IDLE_CONTINUE': {
      // 原样保留当前 phase、epoch 与写入冻结状态
      return {
        state: {
          ...state,
          idlePromptOpen: false,
          lastActivityWallMs: event.nowWallMs,
        },
        effects: [],
      };
    }

    case 'REQUEST_CLEAR_SCREEN': {
      if (
        event.latestSaved.status === 'ok' &&
        event.latestSaved.doc.sessionId !== state.tabSessionId
      ) {
        return {
          state: {
            ...state,
            clearConfirmMode: 'has_other_session',
            remoteDraftPreview: event.latestSaved.doc,
          },
          effects: [],
        };
      }
      return {
        state: {
          ...state,
          clearConfirmMode: 'self_only',
        },
        effects: [],
      };
    }

    case 'CANCEL_CLEAR_SCREEN': {
      return {
        state: {
          ...state,
          clearConfirmMode: 'none',
        },
        effects: [],
      };
    }

    case 'CONFIRM_CLEAR_SCREEN': {
      // R1 闭环：普通清场（owned_only）确认瞬间再次复核归属，若已被另一窗口接管则切分流弹窗绝不误删
      if (
        event.scope === 'owned_only' &&
        event.latestSaved.status === 'ok' &&
        event.latestSaved.doc.sessionId !== state.tabSessionId
      ) {
        return {
          state: {
            ...state,
            clearConfirmMode: 'has_other_session',
            remoteDraftPreview: event.latestSaved.doc,
          },
          effects: [],
        };
      }

      const makeId = event.nextSessionId ?? newSketchSessionId;
      const freshId = makeId();
      const nextEpoch = state.phase.epoch + 1;
      const nextOwnerId =
        !event.alsoLogout && event.authStatus === 'authenticated' && event.authUserId !== null
          ? event.authUserId
          : null;
      const effects: SessionEffect[] = [
        { type: 'discard_pending_slash' },
        { type: 'clear_forms' },
        { type: 'persist_tab_session_id', sessionId: freshId },
        { type: 'reset_blank_doc', sessionId: freshId, ownerId: nextOwnerId },
      ];

      // 二审 R1 + R2 闭环：同标签超时/异账号旧稿（hasOwnedLocalRecord=false 但 sessionId 匹配）同样必须执行归属校验删除，并保留删除重试上下文
      let nextPendingRemoval: PendingClearRemoval | null = null;
      if (event.scope === 'all_storage') {
        nextPendingRemoval = {
          scope: 'all_storage',
          expectedSessionId: state.tabSessionId,
          hadOwnedRecord: true,
        };
        effects.push({
          type: 'remove_storage',
          explicitForce: true,
          expectedSessionId: state.tabSessionId,
          hadOwnedRecord: true,
          forceExecuteRemoval: true,
        });
      } else if (event.scope === 'owned_only') {
        const sameTabRecordExists =
          event.latestSaved.status === 'ok' &&
          event.latestSaved.doc.sessionId === state.tabSessionId;
        // 仅在用户显式点击清空确认且已确认存储内容本身损坏（非读取异常）时允许强制清理损坏记录
        const isConfirmedCorruptRecord =
          event.latestSaved.status === 'corrupt' &&
          event.latestSaved.reason !== 'storage_read_error';
        const shouldRemove =
          sameTabRecordExists || state.hasOwnedLocalRecord || isConfirmedCorruptRecord;
        if (shouldRemove) {
          nextPendingRemoval = {
            scope: isConfirmedCorruptRecord ? 'all_storage' : 'owned_only',
            expectedSessionId: state.tabSessionId,
            hadOwnedRecord: sameTabRecordExists || state.hasOwnedLocalRecord,
          };
          effects.push({
            type: 'remove_storage',
            explicitForce: isConfirmedCorruptRecord,
            expectedSessionId: state.tabSessionId,
            hadOwnedRecord: sameTabRecordExists || state.hasOwnedLocalRecord,
            forceExecuteRemoval: true,
          });
        }
      }
      if (event.alsoLogout) {
        effects.push({ type: 'logout' });
      }
      return {
        state: {
          ...state,
          phase: { kind: 'ready', epoch: nextEpoch },
          tabSessionId: freshId,
          isConfirmedSameTab: true,
          hasOwnedLocalRecord: false,
          hasUserEdits: false,
          saveState: nextPendingRemoval ? 'dirty' : 'clean',
          pendingClearRemoval: nextPendingRemoval,
          corruptNotice: null,
          convertedBannerCanvasId: null,
          idlePromptOpen: false,
          converting: false, // 二审 R4 闭环：清场同步复位 converting，防新会话卡死在转正锁定态
          lastActivityWallMs: event.nowWallMs,
          remoteDraftPreview: null,
          clearConfirmMode: 'none',
        },
        effects,
      };
    }

    case 'CONVERT_START': {
      if (state.converting) return { state, effects: [] };
      return {
        state: { ...state, converting: true },
        effects: [{ type: 'flush_pending_slash' }],
      };
    }

    case 'CONVERT_FAIL': {
      // Claude R4 闭环：状态机自身校验 converting 与 epoch，拒绝迟到失败回调误解锁新转正
      if (!state.converting) return { state, effects: [] };
      if (event.expectedEpoch !== undefined && event.expectedEpoch !== state.phase.epoch) {
        return { state, effects: [] };
      }
      return {
        state: { ...state, converting: false },
        effects: [],
      };
    }

    case 'CONVERT_SUCCESS': {
      // Claude R4 闭环：拒绝迟到转正成功回调污染清场后的新会话或错误跳转
      if (!state.converting) return { state, effects: [] };
      if (event.expectedEpoch !== undefined && event.expectedEpoch !== state.phase.epoch) {
        return { state, effects: [] };
      }
      const effects: SessionEffect[] = [];
      if (state.phase.kind === 'ready') {
        effects.push({ type: 'write_storage', explicitForce: false });
      } else {
        effects.push({ type: 'discard_pending_slash' });
      }
      effects.push({ type: 'allow_leave', target: `/?canvasId=${event.canvasId}` });
      return {
        state: {
          ...state,
          converting: false,
          convertedBannerCanvasId: event.canvasId,
        },
        effects,
      };
    }

    case 'DISMISS_CORRUPT_NOTICE': {
      return {
        state: { ...state, corruptNotice: null },
        effects: [],
      };
    }
  }
}

/** 统一墙钟 30 分钟空闲/回拨检查（供首次指针按下与编辑前调用，防刷新活动时间跳过确认） */
export function isIdleTimeoutDue(
  state: SketchSessionState,
  nowWallMs: number,
  isVisibleNonEmptyOrLoggedIn: boolean,
): boolean {
  if (state.idlePromptOpen || !isVisibleNonEmptyOrLoggedIn) return false;
  const elapsed = nowWallMs - state.lastActivityWallMs;
  return elapsed >= SKETCH_IDLE_TIMEOUT_MS || elapsed < -CLOCK_BACKWARD_TOLERANCE_MS;
}

/** 仅存在无法落盘内容时注册原生 beforeunload 确认（正常已落盘态绝不注册） */
export function shouldRegisterBeforeUnload(
  state: SketchSessionState,
  hasPendingSlash = false,
): boolean {
  if (state.saveState === 'failed') return true;
  if (state.phase.kind !== 'ready') {
    if (state.hasUserEdits || hasPendingSlash) return true;
    if (state.phase.kind === 'awaiting_choice' && state.phase.reason === 'takeover') return true;
  }
  return false;
}

export type LeaveFlushOutcome =
  | 'not_needed'
  | 'ok'
  | 'conflict_takeover'
  | 'conflict_deleted_remotely'
  | 'failed';

export interface LeaveDecision {
  allow: boolean;
  blockReason?: 'save_failed' | 'conflict_takeover' | 'uncommitted_edits';
  nextState: SketchSessionState;
}

/** 统一离页仲裁（finalizeBeforeLeave('leave' | 'convert')） */
export function evaluateLeaveAttempt(
  state: SketchSessionState,
  reason: 'leave' | 'convert',
  flushOutcome: LeaveFlushOutcome,
  remoteDoc?: SketchDocument,
  hasPendingSlash = false,
): LeaveDecision {
  if (reason === 'convert') {
    return { allow: true, nextState: state };
  }

  if (state.phase.kind !== 'ready') {
    if (state.phase.kind === 'awaiting_choice' && state.phase.reason === 'takeover') {
      return { allow: false, blockReason: 'conflict_takeover', nextState: state };
    }
    if (state.hasUserEdits || hasPendingSlash) {
      return { allow: false, blockReason: 'uncommitted_edits', nextState: state };
    }
    return { allow: true, nextState: state };
  }

  if (flushOutcome === 'conflict_takeover' || flushOutcome === 'conflict_deleted_remotely') {
    const nextEpoch = state.phase.epoch + 1;
    return {
      allow: false,
      blockReason: 'conflict_takeover',
      nextState: {
        ...state,
        phase: { kind: 'awaiting_choice', reason: 'takeover', epoch: nextEpoch },
        saveState: 'failed',
        pendingClearRemoval: null,
        remoteDraftPreview: remoteDoc ?? state.remoteDraftPreview,
      },
    };
  }

  if (flushOutcome === 'ok') {
    // R8 + 二审 R2 + Claude R5 闭环：离页重试实际成功后清空未完清场删除上下文并按编辑态收敛状态
    return {
      allow: true,
      nextState: {
        ...state,
        pendingClearRemoval: null,
        saveState: state.pendingClearRemoval ? (state.hasUserEdits ? 'dirty' : 'clean') : 'saved',
      },
    };
  }

  if (flushOutcome === 'failed' || state.saveState === 'failed' || state.pendingClearRemoval !== null) {
    return {
      allow: false,
      blockReason: 'save_failed',
      nextState: {
        ...state,
        saveState: 'failed',
      },
    };
  }

  return { allow: true, nextState: state };
}
