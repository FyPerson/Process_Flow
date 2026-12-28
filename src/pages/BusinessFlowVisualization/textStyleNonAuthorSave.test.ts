// S0（方案 v0.4 §6）：非作者打开画布后的自动保存
//
// 历史数据里普通节点 / 分组 / 文本框可能带文本框三字段。三字段进合并白名单后，
// 如果任一保存分支不透传，非作者「打开即自动保存」会被服务端当成修改他人节点：
//   nodes.modified 非空 → 403 forbidden_modify_others_node。
// 本测试用真实链路：服务端 getCanvasFull 水合 → 客户端加载映射（非作者）→ 保存转换 → computeDelta → saveCanvas。
// 要求：nodes.modified 为空、不触发权限拒绝、三字段仍在库里。

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';
import Database from 'better-sqlite3';
import type { Database as DatabaseType } from 'better-sqlite3';

import { setDbForTesting } from '../../../server/db/index.ts';
import { saveCanvas, getCanvasFull } from '../../../server/services/canvases.ts';
import { computeDelta } from '../../../server/services/merge/computeDelta.ts';
import type { MultiCanvasProjectShape } from '../../../server/services/merge/types.ts';
import type { MultiCanvasProjectInput } from '../../../server/schemas/canvas.ts';
import { MultiCanvasProjectSchema } from '../../../server/schemas/canvas.ts';
import type { UserPublic as ServerUser } from '../../../server/types/user.ts';
import type { UserPublic } from '../../auth/api.ts';
import { storageNodeToFlowNode, type LoadedStorageNode } from './storageNodeToFlowNode.ts';
import { convertNodesToStorage } from '../../hooks/convertNodesToStorage.ts';

const __filename = url.fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MIGRATIONS_DIR = path.join(__dirname, '..', '..', '..', 'server', 'db', 'migrations');

let db: DatabaseType;

beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  for (const f of fs.readdirSync(MIGRATIONS_DIR).filter((x) => x.endsWith('.sql')).sort()) {
    db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, f), 'utf-8'));
  }
  setDbForTesting(db);
});

afterEach(() => {
  setDbForTesting(null);
  db.close();
});

const ALICE_S: ServerUser = { id: 2, username: 'alice', role: 'user', nickname: 'a' };
const BOB_S: ServerUser = { id: 3, username: 'bob', role: 'user', nickname: 'b' };
const BOB_C = { id: 3, username: 'bob', role: 'user', nickname: 'b' } as UserPublic;

// 已按现有加载规则规范化的历史数据：普通节点 / 分组 / 文本框都带三字段（textColor 为合法空串）
function legacyProject(): MultiCanvasProjectInput {
  return {
    version: 2,
    id: 'p1',
    name: 'legacy',
    activeSheetId: 's1',
    sheets: [
      {
        id: 's1',
        name: 'sheet 1',
        nodes: [
          {
            id: 'n_lane',
            name: '导入泳道', type: 'lane', position: { x: 0, y: 0 },
            size: { width: 400, height: 800 }, expandable: false,
            description: '旧说明', style: { background: '#abcdef', width: 999, zIndex: 9 },
            relatedNodeIds: [], textColor: '', textFontFamily: 'kaiti', textFontSize: 24,
          },
          {
            id: 'g_1',
            name: '分组 A',
            label: '分组 A',
            type: 'group',
            position: { x: 0, y: 0 },
            size: { width: 400, height: 300 },
            expandable: false,
            style: { width: 400, height: 300 },
            color: '#3b82f6',
            collapsed: false,
            expandedSize: { width: 400, height: 300 },
            relatedNodeIds: [],
            textFontFamily: 'fangsong',
            textFontSize: 14,
            textColor: '',
          },
          {
            id: 'n_1',
            name: '普通节点',
            systemStatus: 'present',
            type: 'process',
            position: { x: 500, y: 20 },
            size: { width: 120, height: 60 },
            expandable: true,
            style: { width: 120, height: 60 },
            textFontFamily: 'songti',
            textFontSize: 18,
            textColor: '',
          },
          {
            id: 'n_t1',
            name: '入组文本框',
            type: 'text',
            position: { x: 20, y: 30 },
            size: { width: 280, height: 40 },
            expandable: false,
            style: { width: 280, height: 40 },
            parentId: 'g_1',
            textFontFamily: 'kaiti',
            textFontSize: 32,
            textColor: '#dc2626',
            textBackgroundColor: '#f0fdfa',
            textBorderColor: '#5eead4',
            textAlign: 'right',
          },
        ],
        connectors: [],
      },
    ],
  } as MultiCanvasProjectInput;
}

function seed(): number {
  const now = Date.now();
  const now2 = now;
  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, created_at, updated_at) VALUES (?, ?, '_h_', ?, ?, ?)`,
  ).run(1, 'admin', 'admin', now, now2);
  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, created_at, updated_at) VALUES (?, ?, '_h_', ?, ?, ?)`,
  ).run(2, 'alice', 'user', now, now2);
  db.prepare(
    `INSERT INTO users (id, username, password_hash, role, created_at, updated_at) VALUES (?, ?, '_h_', ?, ?, ?)`,
  ).run(3, 'bob', 'user', now, now2);

  const data = legacyProject();
  const r = db
    .prepare(
      `INSERT INTO canvases
         (name, description, visibility, is_public_to_guest, owner_id, data, version,
          created_by, created_at, updated_by, updated_at, archived)
       VALUES (?, ?, 'public', 0, NULL, ?, 1, ?, ?, ?, ?, 0)`,
    )
    .run('legacy', null, JSON.stringify(data), ALICE_S.id, now, ALICE_S.id, now);
  const canvasId = Number(r.lastInsertRowid);
  const insMeta = db.prepare(
    `INSERT INTO nodes_meta
       (canvas_id, sheet_id, node_id, creator_id, created_at, updated_by, updated_at,
        is_deprecated, deprecated_by, deprecated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL)`,
  );
  for (const id of ['n_lane', 'g_1', 'n_1', 'n_t1']) insMeta.run(canvasId, 's1', id, ALICE_S.id, now, ALICE_S.id, now);
  db.prepare(
    `INSERT INTO canvas_versions (canvas_id, version, data, saved_by, saved_at) VALUES (?, 1, ?, ?, ?)`,
  ).run(canvasId, JSON.stringify(data), ALICE_S.id, now);
  return canvasId;
}

/** 模拟非作者 Bob：GET 水合 → 加载映射 → 保存转换 → 得到客户端「打开即自动保存」会发出的 data */
function bobAutosavePayload(canvasId: number): MultiCanvasProjectInput {
  const full = getCanvasFull(canvasId)!;
  const hydrated = full.hydratedData as MultiCanvasProjectInput;
  const sheet = hydrated.sheets[0];
  const flowNodes = (sheet.nodes as unknown as LoadedStorageNode[]).map((n) =>
    storageNodeToFlowNode(n, { user: BOB_C, canvasWritable: true, readOnly: false }),
  );
  const storageNodes = JSON.parse(JSON.stringify(convertNodesToStorage(flowNodes)));
  return { ...hydrated, sheets: [{ ...sheet, nodes: storageNodes }] } as MultiCanvasProjectInput;
}

describe('S0 非作者打开后自动保存（历史带三字段的普通节点 / 分组 / 文本框）', () => {
  it('前置：该自动保存载荷能通过服务端 schema（.strict()，三字段合法）', () => {
    const canvasId = seed();
    const payload = bobAutosavePayload(canvasId);
    const parsed = MultiCanvasProjectSchema.safeParse(payload);
    assert.equal(parsed.success, true, parsed.success ? '' : JSON.stringify(parsed.error.issues));
  });

  it('nodes.modified 为空（computeDelta 对基线无任何节点差异）', () => {
    const canvasId = seed();
    const payload = bobAutosavePayload(canvasId);
    const base = JSON.parse(
      (db.prepare('SELECT data FROM canvases WHERE id=?').get(canvasId) as { data: string }).data,
    ) as MultiCanvasProjectShape;
    const delta = computeDelta(base, payload as unknown as MultiCanvasProjectShape);
    const sheetDelta = delta.sheetsModified.get('s1');
    const modified = sheetDelta ? [...sheetDelta.nodes.modified.keys()] : [];
    assert.deepEqual(modified, [], `nodes.modified 应为空，实际 ${JSON.stringify(sheetDelta && [...sheetDelta.nodes.modified.values()])}`);
    assert.equal(sheetDelta?.nodes.added.size ?? 0, 0);
    assert.equal(sheetDelta?.nodes.removed.size ?? 0, 0);
  });

  it('Bob 实际保存 → ok（不触发 forbidden_modify_others_node），三字段仍在库里', () => {
    const canvasId = seed();
    const payload = bobAutosavePayload(canvasId);
    const r = saveCanvas({ id: canvasId, baseVersion: 1, data: payload, user: BOB_S });
    assert.equal(r.ok, true, JSON.stringify(r));

    const row = db.prepare('SELECT data FROM canvases WHERE id=?').get(canvasId) as { data: string };
    const nodes = (JSON.parse(row.data) as { sheets: { nodes: Record<string, unknown>[] }[] }).sheets[0].nodes;
    const byId = new Map(nodes.map((n) => [n.id as string, n]));
    assert.equal(byId.get('n_lane')!.description, '旧说明');
    assert.deepEqual(byId.get('n_lane')!.style, { background: '#abcdef', width: 999, zIndex: 9 });
    assert.equal(byId.get('n_lane')!.textColor, '');
    assert.equal(byId.get('g_1')!.textColor, '');
    assert.equal(byId.get('g_1')!.textFontFamily, 'fangsong');
    assert.equal(byId.get('n_1')!.systemStatus, 'present');
    assert.equal(byId.get('n_1')!.textColor, '');
    assert.equal(byId.get('n_1')!.textFontSize, 18);
    assert.equal(byId.get('n_t1')!.textColor, '#dc2626');
    assert.equal(byId.get('n_t1')!.textFontFamily, 'kaiti');
    assert.equal(byId.get('n_t1')!.textBackgroundColor, '#f0fdfa');
    assert.equal(byId.get('n_t1')!.textBorderColor, '#5eead4');
    assert.equal(byId.get('n_t1')!.textAlign, 'right');
    assert.equal(byId.get('n_t1')!.parentId, 'g_1');
    // 节点创建者没被改成 Bob
    const metas = db
      .prepare(`SELECT node_id, creator_id FROM nodes_meta WHERE canvas_id=?`)
      .all(canvasId) as { node_id: string; creator_id: number }[];
    for (const m of metas) assert.equal(m.creator_id, ALICE_S.id);
  });
});
