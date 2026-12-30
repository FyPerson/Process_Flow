import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { SketchDocument, SketchPoint, SketchStroke } from '../../types/sketch.ts';
import {
  deserializeSketchDocument,
  measureUtf8Bytes,
  readSketchStorage,
  removeSketchOwned,
  serializeSketchDocument,
  SKETCH_STORAGE_KEY,
  writeSketchOwned,
  type StorageLike,
} from './persistence.ts';

function createMemoryStorage(): StorageLike & { dump: () => Map<string, string> } {
  const map = new Map<string, string>();
  return {
    getItem: (k) => (map.has(k) ? map.get(k)! : null),
    setItem: (k, v) => {
      map.set(k, v);
    },
    removeItem: (k) => {
      map.delete(k);
    },
    dump: () => map,
  };
}

function makeDenseStroke(id: string, count: number, offsetX = 0): SketchStroke {
  const points: SketchPoint[] = [];
  for (let i = 0; i < count; i++) {
    points.push({ x: offsetX + i * 2.345, y: Math.sin(i * 0.25) * 40 });
  }
  return { id, points, color: '#0f766e', width: 3 };
}

function makeValidDoc(sessionId = 'sks_tabA00001'): SketchDocument {
  return {
    version: 1,
    sessionId,
    title: '需求评审白板',
    nodes: [
      {
        id: 'n_start',
        type: 'terminator',
        subType: 'start',
        x: -120.56,
        y: -40.24,
        width: 160,
        height: 58,
        label: '开始',
        inkStrokes: [makeDenseStroke('stk_in1', 150, 10)],
      },
      {
        id: 'n_step1',
        type: 'process',
        x: 160,
        y: -40,
        width: 180,
        height: 68,
        label: '步骤 1',
        inkStrokes: [],
      },
    ],
    edges: [
      {
        id: 'e_1',
        sourceId: 'n_start',
        targetId: 'n_step1',
        sourceSide: 'right',
        targetSide: 'left',
      },
    ],
    freeStrokes: [makeDenseStroke('stk_free1', 200, -300)],
    sessionOwnerId: 7,
    convertedCanvasId: null,
    updatedAt: 1700000000000,
  };
}

describe('TouchSketch persistence — 扁平压缩、1.5MB UTF-8 门禁、损坏拒收与归属复核', () => {
  it('1. 扁平化往返保持负坐标与 1 位小数精度，并自动保形抽稀至 <= 60 点/笔', () => {
    const doc = makeValidDoc();
    const encoded = serializeSketchDocument(doc, 1);
    assert.equal(encoded.ok, true);
    assert.ok(encoded.bytes < 10_000);

    const parsed = JSON.parse(encoded.json) as {
      nodes: Array<{ inkStrokes: Array<{ p: number[] }> }>;
      freeStrokes: Array<{ p: number[] }>;
    };
    assert.ok(parsed.nodes[0].inkStrokes[0].p.length <= 120);
    assert.ok(parsed.freeStrokes[0].p.length <= 120);

    const decoded = deserializeSketchDocument(encoded.json);
    assert.equal(decoded.status, 'ok');
    assert.equal(decoded.doc.sessionId, 'sks_tabA00001');
    assert.equal(decoded.doc.nodes[0].x, -120.6);
    assert.equal(decoded.doc.nodes[0].y, -40.2);
    assert.equal(decoded.doc.edges.length, 1);
    assert.equal(decoded.doc.sessionOwnerId, 7);
  });

  it('2. 损坏存档、缺失 sessionId、重复节点 ID 与重复边 ID 均被严格拒收', () => {
    assert.equal(deserializeSketchDocument('{not-json').status, 'corrupt');

    const base = makeValidDoc();
    const encoded = serializeSketchDocument(base, 1);
    assert.equal(encoded.ok, true);

    const noSession = JSON.parse(encoded.json) as Record<string, unknown>;
    delete noSession.sessionId;
    const rNoSess = deserializeSketchDocument(JSON.stringify(noSession));
    assert.equal(rNoSess.status, 'corrupt');
    assert.equal(rNoSess.reason, 'missing_session_id');

    const dupNode = JSON.parse(encoded.json) as { nodes: Array<Record<string, unknown>> };
    dupNode.nodes.push({ ...dupNode.nodes[0], inkStrokes: [] });
    const rDupNode = deserializeSketchDocument(JSON.stringify(dupNode));
    assert.equal(rDupNode.status, 'corrupt');
    assert.equal(rDupNode.reason, 'duplicate_node_id');

    const dupEdge = JSON.parse(encoded.json) as { edges: Array<Record<string, unknown>> };
    dupEdge.edges.push({ ...dupEdge.edges[0] });
    const rDupEdge = deserializeSketchDocument(JSON.stringify(dupEdge));
    assert.equal(rDupEdge.status, 'corrupt');
    assert.equal(rDupEdge.reason, 'duplicate_edge_id');

    // 方案 §3.2：孤儿边与自环边应静默剔除，保留其余有效节点与连线
    const withOrphan = JSON.parse(encoded.json) as { edges: Array<Record<string, unknown>> };
    withOrphan.edges.push(
      {
        id: 'e_orphan',
        sourceId: 'n_start',
        targetId: 'n_missing',
        sourceSide: 'right',
        targetSide: 'left',
      },
      {
        id: 'e_self',
        sourceId: 'n_start',
        targetId: 'n_start',
        sourceSide: 'right',
        targetSide: 'left',
      },
    );
    const rOrphan = deserializeSketchDocument(JSON.stringify(withOrphan));
    assert.equal(rOrphan.status, 'ok');
    assert.equal(rOrphan.doc.edges.length, 1);
    assert.equal(rOrphan.doc.edges[0].id, 'e_1');
  });

  it('3. 真实 UTF-8 1.5 MB 字节门禁：含超大坐标数字串超 1.5 MB 时拒绝落盘（不按字符数漏判）', () => {
    // 构造 80 节点 × 12 笔 × 60 点（960 笔 <= 1000 上限）配长小数/大坐标数字串突破 1.5MB UTF-8
    const hugeCoord = 1.2345678901234567e200;
    const nodes = Array.from({ length: 80 }, (_, ni) => ({
      id: `n_${ni}`,
      type: 'process' as const,
      x: ni * 200,
      y: 0,
      width: 180,
      height: 68,
      label: `节点中文标题_${ni}`.repeat(8),
      inkStrokes: Array.from({ length: 12 }, (_, si) => ({
        id: `stk_${ni}_${si}`,
        points: Array.from({ length: 60 }, (_, pi) => ({
          x: hugeCoord + pi,
          y: -hugeCoord - pi,
        })),
        color: '#1f2937',
        width: 3,
      })),
    }));
    const doc: SketchDocument = {
      version: 1,
      sessionId: 'sks_big00001',
      title: '超大体积测试',
      nodes,
      edges: [],
      freeStrokes: [],
      sessionOwnerId: null,
      updatedAt: 1700000000000,
    };
    const encoded = serializeSketchDocument(doc, 1);
    assert.equal(encoded.ok, false);
    assert.equal(encoded.reason, 'quota_exceeded');
    assert.ok(measureUtf8Bytes('中文') === 6);
  });

  it('4. 写入前与删除前归属复核：另一窗口 B 写入或清场后，旧窗 A 写/删均触发 conflict 而非静默覆写', () => {
    const storage = createMemoryStorage();
    const docA = makeValidDoc('sks_tabA00001');
    const docB = makeValidDoc('sks_tabB00002');

    // A 写入成功
    const wA = writeSketchOwned(storage, docA, 'sks_tabA00001', false);
    assert.equal(wA.ok, true);

    // B 显式覆盖写入接管
    const wB = writeSketchOwned(storage, docB, 'sks_tabB00002', false, true);
    assert.equal(wB.ok, true);

    // 后台 A 再次尝试普通写/删，必须返回 conflict_takeover 且保留 B 数据完好
    const wA2 = writeSketchOwned(storage, docA, 'sks_tabA00001', true, false);
    assert.equal(wA2.ok, false);
    assert.equal(wA2.reason, 'conflict_takeover');
    assert.equal(wA2.remoteDoc?.sessionId, 'sks_tabB00002');

    const rmA = removeSketchOwned(storage, 'sks_tabA00001', true, false);
    assert.equal(rmA.ok, false);
    assert.equal(rmA.reason, 'conflict_takeover');
    const afterRmA = readSketchStorage(storage);
    assert.equal(afterRmA.status, 'ok');
    assert.equal(afterRmA.doc.sessionId, 'sks_tabB00002');

    // 若 B 清空了存储，已拥有本地记录的 A 再写必须感知 conflict_deleted_remotely；而删除操作应幂等成功（Claude R2）
    storage.removeItem(SKETCH_STORAGE_KEY);
    const wA3 = writeSketchOwned(storage, docA, 'sks_tabA00001', true, false);
    assert.equal(wA3.ok, false);
    assert.equal(wA3.reason, 'conflict_deleted_remotely');

    const rmAEmpty = removeSketchOwned(storage, 'sks_tabA00001', true, false);
    assert.equal(rmAEmpty.ok, true);
  });

  it('5. Codex P3 R2：普通写删遇损坏/高版本记录或读取抛错时 fail-closed，仅显式强覆写可替换', () => {
    const storage = createMemoryStorage();
    const docA = makeValidDoc('sks_tabA00001');

    // 模拟高版本记录（version: 2）
    storage.setItem(
      SKETCH_STORAGE_KEY,
      JSON.stringify({ version: 2, sessionId: 'sks_future01' }),
    );
    const wUnknown = writeSketchOwned(storage, docA, 'sks_tabA00001', false, false);
    assert.equal(wUnknown.ok, false);
    assert.equal(wUnknown.reason, 'corrupt_storage');
    assert.equal(wUnknown.corruptReason, 'unsupported_version');

    const rmUnknown = removeSketchOwned(storage, 'sks_tabA00001', false, false);
    assert.equal(rmUnknown.ok, false);
    assert.equal(rmUnknown.reason, 'corrupt_storage');
    // 原记录未被静默破坏
    assert.ok(storage.getItem(SKETCH_STORAGE_KEY)?.includes('"version":2'));

    // 显式强制确认可以覆盖/清理
    const wForce = writeSketchOwned(storage, docA, 'sks_tabA00001', false, true);
    assert.equal(wForce.ok, true);

    // 读取抛错但写删可成功时，普通写删必须中止保护原稿
    let wrote = false;
    let removed = false;
    const flakyStorage: StorageLike = {
      getItem: () => {
        throw new Error('temporary read failure');
      },
      setItem: () => {
        wrote = true;
      },
      removeItem: () => {
        removed = true;
      },
    };
    const wFlaky = writeSketchOwned(flakyStorage, docA, 'sks_tabA00001', false, false);
    assert.equal(wFlaky.ok, false);
    assert.equal(wFlaky.reason, 'storage_error');
    const rmFlaky = removeSketchOwned(flakyStorage, 'sks_tabA00001', false, false);
    assert.equal(rmFlaky.ok, false);
    assert.equal(rmFlaky.reason, 'storage_error');
    assert.equal(wrote, false);
    assert.equal(removed, false);
  });

  it('6. Codex P3 R3：序列化复用结构契约，拒绝重复 ID/超限尺寸文档落盘且合法序列化必可回读', () => {
    const dupDoc = makeValidDoc('sks_dup00001');
    dupDoc.nodes.push({ ...dupDoc.nodes[0], inkStrokes: [] });
    const dupRes = serializeSketchDocument(dupDoc, 1);
    assert.equal(dupRes.ok, false);
    assert.equal(dupRes.reason, 'invalid_document');

    const wideDoc = makeValidDoc('sks_wide0001');
    wideDoc.nodes[0].width = 10001;
    const wideRes = serializeSketchDocument(wideDoc, 1);
    assert.equal(wideRes.ok, false);
    assert.equal(wideRes.reason, 'invalid_document');

    // 正常写入保护：非法文档不得覆盖已保存的合法记录
    const storage = createMemoryStorage();
    const okDoc = makeValidDoc('sks_good0001');
    assert.equal(writeSketchOwned(storage, okDoc, 'sks_good0001', false).ok, true);
    const badWrite = writeSketchOwned(storage, dupDoc, 'sks_good0001', true, false);
    assert.equal(badWrite.ok, false);
    assert.equal(badWrite.reason, 'invalid_document');
    const afterBad = readSketchStorage(storage);
    assert.equal(afterBad.status, 'ok');
    assert.equal(afterBad.doc.nodes.length, 2);
  });
});
