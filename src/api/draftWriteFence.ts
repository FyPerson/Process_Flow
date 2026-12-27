// 客户端草稿唯一实例标识、单调写序号与画布修订号跟踪（十审 Codex R1–R5 + Claude R1–R3）
//
// 设计：
// - clientId：每个页面实例在内存中一次性生成的唯一 ID（优先 crypto.randomUUID，零 localStorage 访问，
//   杜绝双标签页并发初始化撞号与禁存储环境抛 SecurityError）；
// - clientSeq：同页面实例内严格单调递增，PUT 与 DELETE 共享同一序号空间，供服务端 draft_client_fences 防乱序/防复活；
// - knownRevision / adoptedRevision：按 canvasId 记录本页已知的服务端权威草稿修订号与已恢复接管的修订号，
//   供 PUT/DELETE 与服务端 draft_revisions 做严格 CAS。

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

// 按画布记录本页已知的服务端权威草稿修订号（来自 GET /draft 200/404 或最近一次成功 PUT/DELETE）
const knownRevisionByCanvas = new Map<number, number>();
// 按画布记录用户在恢复弹窗中明确点击"恢复"后接管的草稿修订号（用于未发首次 PUT 前直接主保存清理）
const adoptedRevisionByCanvas = new Map<number, number>();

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
}

export function clearAdoptedDraftRevision(canvasId: number): void {
  adoptedRevisionByCanvas.delete(canvasId);
}

export function resetDraftCanvasRevisionsForTesting(): void {
  knownRevisionByCanvas.clear();
  adoptedRevisionByCanvas.clear();
}
