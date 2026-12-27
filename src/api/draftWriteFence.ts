// 客户端草稿写代次与单调写序号（五至八审 Codex R1–R2 + Claude R1–R2）
//
// 设计：
// - clientGen：每次页面加载分配一次并写入 localStorage，绝不在获焦/切回前台/发 DELETE 前静默窃取其他标签页的更高代次；
// - clientSeq：同一页面实例内单调递增，草稿 PUT 与 DELETE 共享同一序号空间；
// - promoteDraftClientGen：仅在收到服务端 staleIgnored 阻塞历史快照、且用户在本页产生新编辑意图后显式调用。

const GEN_STORAGE_KEY = 'business-flow:draft-client-gen:v1';

let cachedClientGen: number | null = null;
let monotonicSeq = 0;

function readStoredGen(): number {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(GEN_STORAGE_KEY);
      const prev = raw ? Number(raw) : 0;
      if (Number.isSafeInteger(prev) && prev > 0) return prev;
    }
  } catch {
    // ignore storage access errors
  }
  return 0;
}

function writeStoredGen(gen: number): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(GEN_STORAGE_KEY, String(gen));
    }
  } catch {
    // ignore storage access errors
  }
}

export function getDraftClientGen(): number {
  if (cachedClientGen !== null) return cachedClientGen;
  const prev = readStoredGen();
  const nextGen = Math.max(Date.now(), prev + 1);
  writeStoredGen(nextGen);
  cachedClientGen = nextGen;
  return nextGen;
}

// 九审 Codex R2 + Claude R1：浏览器环境下模块加载时即固定本页 clientGen，
// 避免旧标签页延迟到首次 PUT/DELETE 才惰性分配而反超期间他页已写入的代次
if (typeof window !== 'undefined' && typeof localStorage !== 'undefined') {
  getDraftClientGen();
}

/** 仅在用户产生新编辑意图（快照变化解除 stale 阻塞）后显式提升本页代次至严格高于服务端已知水位 */
export function promoteDraftClientGen(minGenExclusive = 0): number {
  const current = cachedClientGen ?? 0;
  const stored = readStoredGen();
  const floor = Math.max(current, stored, minGenExclusive);
  const nextGen = Math.max(Date.now(), floor + 1);
  writeStoredGen(nextGen);
  cachedClientGen = nextGen;
  monotonicSeq = 0;
  return nextGen;
}

export function nextDraftWriteStamp(): { clientGen: number; clientSeq: number } {
  monotonicSeq += 1;
  return {
    clientGen: getDraftClientGen(),
    clientSeq: monotonicSeq,
  };
}

/** 仅用于估算下一条 PUT 请求体字节数（不消费序号） */
export function peekNextDraftWriteStamp(): { clientGen: number; clientSeq: number } {
  return {
    clientGen: getDraftClientGen(),
    clientSeq: monotonicSeq + 1,
  };
}
