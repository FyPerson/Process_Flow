// 客户端草稿按画布会话隔离的唯一实例标识、单调写序号、修订号与恢复决策跟踪（十四审 Codex R2–R4）
//
// 设计：
// - sessionClientIdByCanvas：每次进入画布（beginDraftCanvasSession）重新生成纯内存唯一 clientId（零 localStorage），
//   既杜绝同页多标签页撞号与禁存储 SecurityError，也确保同一 SPA 会话离开并重入某画布时不会沿用上次访问的 ownedBySelf 权限；
// - isDraftCanvasSessionActive(canvasId, clientId)：纯只读校验，统一拦截重入/切换画布/切换账号后迟到的 GET/PUT/DELETE 回调；
// - clientSeq：单调递增写序号，PUT 与 DELETE 共享同一序号空间，供服务端 draft_client_fences 防乱序/防复活；
// - knownRevision / adoptedRevision：按 canvasId 记录当前会话已确认的权威修订号；切走/重入画布或切换账号时清除；
// - recoveryDecisionByCanvas：记录用户在恢复弹窗中的显式决策（restored / discarded / kept）及代数 epoch，
//   供 useDraftAutosave 精确区分放弃/保留/恢复语义（干净画布在放弃或保留后绝不复活或覆盖服务端草稿）；
// - discardInFlightByCanvas：标记条件放弃进行中，阻止自动保存补探测在放弃期间并发读取旧草稿。

function createUniqueClientId(): string {
  try {
    if (typeof globalThis.crypto?.randomUUID === 'function') {
      return `tab_${globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 24)}`;
    }
  } catch {
    // fallback below
  }
  const rand = Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10);
  return `tab_${Date.now().toString(36)}_${rand}`;
}

let monotonicSeq = 0;

export type DraftRecoveryDecisionKind = 'none' | 'restored' | 'discarded' | 'kept';

export interface DraftRecoveryDecisionRecord {
  epoch: number;
  kind: DraftRecoveryDecisionKind;
}

// 按画布会话隔离的唯一客户端标识（进入画布时刷新，离开或切换账号时清空）
const sessionClientIdByCanvas = new Map<number, string>();
// 按画布记录本会话已确认可基于其写入的服务端权威草稿修订号
const knownRevisionByCanvas = new Map<number, number>();
// 按画布记录用户在恢复弹窗中明确点击"恢复"后接管的草稿修订号（用于未发首次 PUT 前直接主保存清理）
const adoptedRevisionByCanvas = new Map<number, number>();
// 按画布记录用户显式决策代数与类型（restored / discarded / kept）
const recoveryDecisionByCanvas = new Map<number, DraftRecoveryDecisionRecord>();
// 按画布标记恢复弹窗条件放弃进行中（阻止自动保存补探测并发重拉旧草稿）
const discardInFlightByCanvas = new Set<number>();

export interface DraftClientStamp {
  clientId: string;
  clientSeq: number;
}

/** 获取指定画布当前会话的 clientId（尚未建立会话时惰性初始化） */
export function getDraftClientId(canvasId: number): string {
  let id = sessionClientIdByCanvas.get(canvasId);
  if (!id) {
    id = createUniqueClientId();
    sessionClientIdByCanvas.set(canvasId, id);
  }
  return id;
}

/**
 * 纯只读校验指定 (canvasId, clientId) 是否仍属于当前活跃画布会话（不触发惰性初始化）。
 * 只要经历过离开/重入画布或登录/登出/切换账号，sessionClientIdByCanvas 中的映射已被删除或更换，返回 false，
 * 统一防止旧异步 GET/PUT/DELETE 回包污染新会话或新账号的修订号缓存。
 */
export function isDraftCanvasSessionActive(canvasId: number, clientId: string): boolean {
  return sessionClientIdByCanvas.get(canvasId) === clientId;
}

/**
 * 为指定画布开启全新编辑/恢复会话：
 * 生成全新的 clientId 并清空该画布上次访问遗留的 known/adopted 修订号与放弃中标记。
 */
export function beginDraftCanvasSession(canvasId: number): string {
  const freshId = createUniqueClientId();
  sessionClientIdByCanvas.set(canvasId, freshId);
  knownRevisionByCanvas.delete(canvasId);
  adoptedRevisionByCanvas.delete(canvasId);
  discardInFlightByCanvas.delete(canvasId);
  return freshId;
}

/** 离开画布时清理该画布的会话缓存（避免重入或登出前残留） */
export function clearDraftCanvasSession(canvasId: number): void {
  sessionClientIdByCanvas.delete(canvasId);
  knownRevisionByCanvas.delete(canvasId);
  adoptedRevisionByCanvas.delete(canvasId);
  discardInFlightByCanvas.delete(canvasId);
}

/** 登录/登出/切换账号时清空所有画布的修订号、接管态、决策态与会话 clientId */
export function resetAllDraftClientState(): void {
  sessionClientIdByCanvas.clear();
  knownRevisionByCanvas.clear();
  adoptedRevisionByCanvas.clear();
  recoveryDecisionByCanvas.clear();
  discardInFlightByCanvas.clear();
}

export function setDraftDiscardInFlight(canvasId: number, active: boolean): void {
  if (active) {
    discardInFlightByCanvas.add(canvasId);
  } else {
    discardInFlightByCanvas.delete(canvasId);
  }
}

export function isDraftDiscardInFlight(canvasId: number): boolean {
  return discardInFlightByCanvas.has(canvasId);
}

export function nextDraftWriteStamp(canvasId: number): DraftClientStamp {
  monotonicSeq += 1;
  return {
    clientId: getDraftClientId(canvasId),
    clientSeq: monotonicSeq,
  };
}

/** 仅用于估算下一条 PUT 请求体字节数（不消费序号） */
export function peekNextDraftWriteStamp(canvasId: number): DraftClientStamp {
  return {
    clientId: getDraftClientId(canvasId),
    clientSeq: monotonicSeq + 1,
  };
}

export function getKnownDraftRevision(canvasId: number): number | undefined {
  return knownRevisionByCanvas.get(canvasId);
}

export function setKnownDraftRevision(canvasId: number, revision: number): void {
  const prev = knownRevisionByCanvas.get(canvasId);
  if (prev === undefined || revision > prev) {
    knownRevisionByCanvas.set(canvasId, revision);
  }
}

export function getAdoptedDraftRevision(canvasId: number): number | undefined {
  return adoptedRevisionByCanvas.get(canvasId);
}

export function setAdoptedDraftRevision(canvasId: number, revision: number): void {
  adoptedRevisionByCanvas.set(canvasId, revision);
  setKnownDraftRevision(canvasId, revision);
  recordDraftRecoveryDecision(canvasId, 'restored');
}

export function clearAdoptedDraftRevision(canvasId: number): void {
  adoptedRevisionByCanvas.delete(canvasId);
}

export function getDraftRecoveryDecision(canvasId: number): DraftRecoveryDecisionRecord {
  return recoveryDecisionByCanvas.get(canvasId) ?? { epoch: 0, kind: 'none' };
}

export function getDraftAdoptionEpoch(canvasId: number): number {
  return getDraftRecoveryDecision(canvasId).epoch;
}

export function recordDraftRecoveryDecision(
  canvasId: number,
  kind: Exclude<DraftRecoveryDecisionKind, 'none'>,
): DraftRecoveryDecisionRecord {
  const next: DraftRecoveryDecisionRecord = {
    epoch: getDraftRecoveryDecision(canvasId).epoch + 1,
    kind,
  };
  recoveryDecisionByCanvas.set(canvasId, next);
  return next;
}

export function resetDraftCanvasRevisionsForTesting(): void {
  resetAllDraftClientState();
}
