// 客户端草稿按画布会话隔离的唯一实例标识、单调写序号与修订号跟踪（十二审 Codex R2 + Claude R1/R2）
//
// 设计：
// - sessionClientIdByCanvas：每次进入画布（beginDraftCanvasSession）重新生成纯内存唯一 clientId（零 localStorage），
//   既杜绝同页多标签页撞号与禁存储 SecurityError，也确保同一 SPA 会话离开并重入某画布时不会沿用上次访问的 ownedBySelf 权限；
// - clientSeq：单调递增写序号，PUT 与 DELETE 共享同一序号空间，供服务端 draft_client_fences 防乱序/防复活；
// - knownRevision / adoptedRevision：按 canvasId 记录当前会话已确认的权威修订号；切走/重入画布时清除，
//   登录/登出/切换账号时通过 resetAllDraftClientState() 整库清空，绝不跨用户或跨重入残留；
// - adoptionEpoch：仅在用户通过恢复弹窗明确决策（恢复/放弃/保留）时递增，用于安全解除跨页冲突暂停态与 stale 阻塞。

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

// 按画布会话隔离的唯一客户端标识（进入画布时刷新，离开或切换账号时清空）
const sessionClientIdByCanvas = new Map<number, string>();
// 按画布记录本会话已确认可基于其写入的服务端权威草稿修订号
const knownRevisionByCanvas = new Map<number, number>();
// 按画布记录用户在恢复弹窗中明确点击"恢复"后接管的草稿修订号（用于未发首次 PUT 前直接主保存清理）
const adoptedRevisionByCanvas = new Map<number, number>();
// 按画布记录用户显式决策代数（恢复/放弃/保留后递增，通知 autosave 解除跨页冲突阻塞）
const adoptionEpochByCanvas = new Map<number, number>();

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
 * 纯只读校验指定 (canvasId, clientId) 是否仍属于当前活跃画布会话（不触发惰性初始化；十三审 Codex R4）。
 * 只要经历过离开/重入画布或登录/登出/切换账号，sessionClientIdByCanvas 中的映射已被删除或更换，返回 false，
 * 防止旧异步 DELETE 回包污染新会话或新账号的修订号缓存。
 */
export function isDraftCanvasSessionActive(canvasId: number, clientId: string): boolean {
  return sessionClientIdByCanvas.get(canvasId) === clientId;
}

/**
 * 为指定画布开启全新编辑/恢复会话（十二审 Codex R2 + Claude R1）：
 * 生成全新的 clientId 并清空该画布上次访问遗留的 known/adopted 修订号，
 * 强制新会话在 GET /draft 探测完成且用户明确决策前不得复用历史会话授权。
 */
export function beginDraftCanvasSession(canvasId: number): string {
  const freshId = createUniqueClientId();
  sessionClientIdByCanvas.set(canvasId, freshId);
  knownRevisionByCanvas.delete(canvasId);
  adoptedRevisionByCanvas.delete(canvasId);
  return freshId;
}

/** 离开画布时清理该画布的会话缓存（避免重入或登出前残留） */
export function clearDraftCanvasSession(canvasId: number): void {
  sessionClientIdByCanvas.delete(canvasId);
  knownRevisionByCanvas.delete(canvasId);
  adoptedRevisionByCanvas.delete(canvasId);
}

/** 登录/登出/切换账号时清空所有画布的修订号、接管态与会话 clientId（十二审 Claude R2） */
export function resetAllDraftClientState(): void {
  sessionClientIdByCanvas.clear();
  knownRevisionByCanvas.clear();
  adoptedRevisionByCanvas.clear();
  adoptionEpochByCanvas.clear();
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
  bumpDraftAdoptionEpoch(canvasId);
}

export function clearAdoptedDraftRevision(canvasId: number): void {
  adoptedRevisionByCanvas.delete(canvasId);
}

export function getDraftAdoptionEpoch(canvasId: number): number {
  return adoptionEpochByCanvas.get(canvasId) ?? 0;
}

export function bumpDraftAdoptionEpoch(canvasId: number): void {
  adoptionEpochByCanvas.set(canvasId, (adoptionEpochByCanvas.get(canvasId) ?? 0) + 1);
}

export function resetDraftCanvasRevisionsForTesting(): void {
  resetAllDraftClientState();
}
