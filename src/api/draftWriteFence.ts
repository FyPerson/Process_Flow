// 客户端草稿写代次与单调写序号（五审 Codex R1 跨页重载 / DELETE 防乱序覆写）
//
// 设计：
// - clientGen：每次页面加载从 localStorage 读取并单调递增（退化为 Date.now()），
//   保证刷新后的新页面实例代次严格高于旧页面尚未到达服务端的 keepalive 请求。
// - clientSeq：同一页面实例内单调递增，草稿 PUT 与 DELETE 共享同一序号空间，
//   确保主版本保存/放弃草稿发出 DELETE 推进服务端水位后，更早发出的在途 PUT 无法复活已删草稿。

const GEN_STORAGE_KEY = 'business-flow:draft-client-gen:v1';

let cachedClientGen: number | null = null;
let monotonicSeq = 0;

export function getDraftClientGen(): number {
  if (cachedClientGen !== null) return cachedClientGen;
  let nextGen = Date.now();
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(GEN_STORAGE_KEY);
      const prev = raw ? Number(raw) : 0;
      if (Number.isSafeInteger(prev) && prev >= nextGen) {
        nextGen = prev + 1;
      }
      localStorage.setItem(GEN_STORAGE_KEY, String(nextGen));
    }
  } catch {
    // localStorage 禁用时退化为当前时间戳
  }
  cachedClientGen = nextGen;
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
