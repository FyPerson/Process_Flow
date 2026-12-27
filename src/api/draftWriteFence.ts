// 客户端草稿按画布会话隔离的唯一实例标识、单调写序号、修订号与恢复决策跟踪（十五审 Codex R1–R3 + Claude R1/R3）
//
// 设计：
// - sessionClientIdByCanvas：每次进入画布（beginDraftCanvasSession）重新生成纯内存唯一 clientId（零 localStorage）；
// - isDraftCanvasSessionActive(canvasId, clientId)：纯只读校验，统一拦截重入/切换画布/切换账号后迟到的 GET/PUT/DELETE 回调；
// - recoveryOpGenByCanvas：首次探测、自动保存补探测与条件放弃共享的操作代数，任何放弃启动/冲突复查/用户决策均推进代数使更早探测失效；
// - discardInFlightStampByCanvas：按请求写戳键绑定条件放弃进行态，finally 仅清理自身写戳，不因代数推进残留；
// - recoveryDecisionByCanvas：记录用户显式决策（restored / discarded / kept）及代数 epoch；
//   其中 kept 绝不写入 knownRevision 且保持自动覆盖暂停，确保用户选择保留的原服务端草稿无论画布是否 dirty 均不被覆盖。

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
// 按画布记录首次探测、补探测与条件放弃共享的操作代数（十五审 Codex R2）
const recoveryOpGenByCanvas = new Map<number, number>();
// 按画布绑定当前在途条件放弃请求的唯一写戳键（十五审 Claude R3）
const discardInFlightStampByCanvas = new Map<number, string>();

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
 */
export function isDraftCanvasSessionActive(canvasId: number, clientId: string): boolean {
  return sessionClientIdByCanvas.get(canvasId) === clientId;
}

export function getDraftRecoveryOpGen(canvasId: number): number {
  return recoveryOpGenByCanvas.get(canvasId) ?? 0;
}

export function advanceDraftRecoveryOpGen(canvasId: number): number {
  const next = getDraftRecoveryOpGen(canvasId) + 1;
  recoveryOpGenByCanvas.set(canvasId, next);
  return next;
}

/**
 * 为指定画布开启全新编辑/恢复会话：
 * 生成全新的 clientId、推进共享操作代数并清空该画布上次访问遗留的 known/adopted 修订号与放弃中标记。
 */
export function beginDraftCanvasSession(canvasId: number): string {
  const freshId = createUniqueClientId();
  sessionClientIdByCanvas.set(canvasId, freshId);
  knownRevisionByCanvas.delete(canvasId);
  adoptedRevisionByCanvas.delete(canvasId);
  discardInFlightStampByCanvas.delete(canvasId);
  advanceDraftRecoveryOpGen(canvasId);
  return freshId;
}

/** 离开画布时清理该画布的会话缓存（避免重入或登出前残留） */
export function clearDraftCanvasSession(canvasId: number): void {
  sessionClientIdByCanvas.delete(canvasId);
  knownRevisionByCanvas.delete(canvasId);
  adoptedRevisionByCanvas.delete(canvasId);
  discardInFlightStampByCanvas.delete(canvasId);
  advanceDraftRecoveryOpGen(canvasId);
}

/** 登录/登出/切换账号时清空所有画布的修订号、接管态、决策态与会话 clientId */
export function resetAllDraftClientState(): void {
  sessionClientIdByCanvas.clear();
  knownRevisionByCanvas.clear();
  adoptedRevisionByCanvas.clear();
  recoveryDecisionByCanvas.clear();
  recoveryOpGenByCanvas.clear();
  discardInFlightStampByCanvas.clear();
}

export function beginDraftDiscardInFlight(canvasId: number, stampKey: string): void {
  discardInFlightStampByCanvas.set(canvasId, stampKey);
}

export function endDraftDiscardInFlight(canvasId: number, stampKey: string): void {
  if (discardInFlightStampByCanvas.get(canvasId) === stampKey) {
    discardInFlightStampByCanvas.delete(canvasId);
  }
}

export function clearDraftDiscardInFlightForCanvas(canvasId: number): void {
  discardInFlightStampByCanvas.delete(canvasId);
}

export function isDraftDiscardInFlight(canvasId: number): boolean {
  return discardInFlightStampByCanvas.has(canvasId);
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

/** 十五审 Claude R1：冲突或主保存跳过他页草稿后清除陈旧修订号，触发下次编辑重新探测并交由恢复弹窗决策 */
export function clearKnownDraftRevision(canvasId: number): void {
  knownRevisionByCanvas.delete(canvasId);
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
