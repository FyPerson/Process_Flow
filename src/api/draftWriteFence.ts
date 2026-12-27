// 客户端草稿唯一实例标识、单调写序号与画布修订号跟踪（十一审 Codex R1–R5）
//
// 设计：
// - clientId：每个页面实例在内存中一次性生成的唯一 ID（优先 crypto.randomUUID，零 localStorage 访问，
//   杜绝双标签页并发初始化撞号与禁存储环境抛 SecurityError）；
// - clientSeq：同页面实例内严格单调递增，PUT 与 DELETE 共享同一序号空间，供服务端 draft_client_fences 防乱序/防复活；
// - knownRevision / adoptedRevision：按 canvasId 记录本页已确认的服务端权威草稿修订号与已恢复接管的修订号，
//   knownRevision 仅通过 GET 404 / 成功 PUT / 成功 DELETE / 用户显式确认恢复或保留更新，
//   绝不由 stale_conflict 回包静默采纳（防止未查看/未接管即覆盖他页草稿）；
// - adoptionEpoch：仅在用户通过恢复弹窗明确决策（恢复/放弃/保留）时递增，用于安全解除跨页冲突暂停态。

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

const PAGE_CLIENT_ID = createUniqueClientId();
let monotonicSeq = 0;

// 按画布记录本页已确认可基于其写入的服务端权威草稿修订号
const knownRevisionByCanvas = new Map<number, number>();
// 按画布记录用户在恢复弹窗中明确点击"恢复"后接管的草稿修订号（用于未发首次 PUT 前直接主保存清理）
const adoptedRevisionByCanvas = new Map<number, number>();
// 按画布记录用户显式决策代数（恢复/放弃/保留后递增，通知 autosave 解除跨页冲突阻塞）
const adoptionEpochByCanvas = new Map<number, number>();

export interface DraftClientStamp {
  clientId: string;
  clientSeq: number;
}

export function getDraftClientId(): string {
  return PAGE_CLIENT_ID;
}

export function nextDraftWriteStamp(): DraftClientStamp {
  monotonicSeq += 1;
  return {
    clientId: PAGE_CLIENT_ID,
    clientSeq: monotonicSeq,
  };
}

/** 仅用于估算下一条 PUT 请求体字节数（不消费序号） */
export function peekNextDraftWriteStamp(): DraftClientStamp {
  return {
    clientId: PAGE_CLIENT_ID,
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
  knownRevisionByCanvas.clear();
  adoptedRevisionByCanvas.clear();
  adoptionEpochByCanvas.clear();
}
