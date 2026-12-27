// 客户端草稿写代次与单调写序号（五/六审 Codex R1–R2 + Claude R1–R2）
//
// 设计：
// - clientGen：每次页面加载从 localStorage 读取并单调递增（退化为 Date.now()），
//   保证刷新后的新页面实例代次严格高于旧页面尚未到达服务端的 keepalive 请求。
// - clientSeq：同一页面实例内单调递增，草稿 PUT 与 DELETE 共享同一序号空间，
//   确保主版本保存/放弃草稿发出 DELETE 推进服务端水位后，更早发出的在途 PUT 无法复活已删草稿。
// - promoteDraftClientGen / syncDraftClientGenFromStorage：
//   当存活的旧标签页收到服务端 staleIgnored（附带 currentWatermark）或重新切回前台时，
//   主动把本页 clientGen 提升到高于最新水位并回写 localStorage，既保跨重载防护，又避免双标签页/跨设备时钟偏差长期压制存活页。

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

/** 将当前存活页面的 clientGen 提升至严格高于 minGenExclusive（及当前存储/本地代次），并重置本代次序号 */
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

/** 切回前台/获焦时检查同浏览器是否有更新标签页写入了更高代次；若有则自动提升本页代次 */
export function syncDraftClientGenFromStorage(): number {
  const current = getDraftClientGen();
  const stored = readStoredGen();
  if (stored > current) {
    return promoteDraftClientGen(stored);
  }
  return current;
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
