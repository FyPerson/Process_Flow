// S0（泳道与系统现状标注 方案 v0.4 §6「合并」1-6）：文本框三字段 textFontFamily / textFontSize / textColor
// 进合并白名单（merge/types.ts NODE_DIFF_FIELDS + StorageNodeContentFields）后的端到端行为。
//
// 缺陷 #1 的服务端侧：三字段不在白名单 → 并发合并静默丢失，且非作者修改/清除他人节点该字段
// 不产生 nodes.modified → 绕过 forbidden_modify_others_node。
//
// 结构沿用 canvases.merge.test.ts：内存 db + migration + setDbForTesting。
// 三个字段各跑一遍全部用例（表驱动）。

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';
import Database from 'better-sqlite3';
import type { Database as DatabaseType } from 'better-sqlite3';

import { setDbForTesting } from '../db/index.ts';
import { saveCanvas } from './canvases.ts';
import type { UserPublic } from '../types/user.ts';
import type { MultiCanvasProjectInput } from '../schemas/canvas.ts';
import { NODE_DIFF_FIELDS } from './merge/types.ts';

const __filename = url.fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MIGRATIONS_DIR = path.join(__dirname, '..', 'db', 'migrations');

let db: DatabaseType;

beforeEach(() => {
  db = new Database(':memory:');
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  const files = fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const file of files) {
    db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf-8'));
  }
  setDbForTesting(db);
});

afterEach(() => {
  setDbForTesting(null);
  db.close();
});

const ADMIN: UserPublic = { id: 1, username: 'admin', role: 'admin', nickname: 'fixture_nick' };
const ALICE: UserPublic = { id: 2, username: 'alice', role: 'user', nickname: 'fixture_nick' };
const BOB: UserPublic = { id: 3, username: 'bob', role: 'user', nickname: 'fixture_nick' };

function seedUsers() {
  const now = Date.now();
  const stmt = db.prepare(
    `INSERT INTO users (id, username, password_hash, role, created_at, updated_at)
     VALUES (?, ?, '_test_hash_', ?, ?, ?)`,
  );
  stmt.run(ADMIN.id, ADMIN.username, ADMIN.role, now, now);
  stmt.run(ALICE.id, ALICE.username, ALICE.role, now, now);
  stmt.run(BOB.id, BOB.username, BOB.role, now, now);
}

type FieldKey =
  | 'textFontFamily'
  | 'textFontSize'
  | 'textColor'
  | 'textBackgroundColor'
  | 'textBorderColor'
  | 'textAlign';

// 六字段各自的 [基线值, 值 1, 值 2]
const FIELD_CASES: { field: FieldKey; base: unknown; v1: unknown; v2: unknown }[] = [
  { field: 'textFontFamily', base: 'heiti', v1: 'kaiti', v2: 'songti' },
  { field: 'textFontSize', base: 24, v1: 32, v2: 48 },
  { field: 'textColor', base: '#000000', v1: '#dc2626', v2: '#16a34a' },
  { field: 'textBackgroundColor', base: '#f8fafc', v1: '#f0fdfa', v2: '#fffbeb' },
  { field: 'textBorderColor', base: '#cbd5e1', v1: '#5eead4', v2: '#fcd34d' },
  { field: 'textAlign', base: 'left', v1: 'center', v2: 'right' },
];

type SheetNode = MultiCanvasProjectInput['sheets'][number]['nodes'][number];

/** 基线：1 sheet / 文本框 t1（Alice 创建，三字段都有值）+ 普通节点 n2 */
function baseProject(): MultiCanvasProjectInput {
  return {
    version: 2,
    id: 'p1',
    name: 'test',
    activeSheetId: 's1',
    sheets: [
      {
        id: 's1',
        name: 'sheet 1',
        nodes: [
          {
            id: 't1',
            name: 'text 1',
            type: 'text',
            position: { x: 0, y: 0 },
            size: { width: 280, height: 40 },
            expandable: false,
            textFontFamily: 'heiti',
            textFontSize: 24,
            textColor: '#000000',
            textBackgroundColor: '#f8fafc',
            textBorderColor: '#cbd5e1',
            textAlign: 'left',
          },
          {
            id: 'n2',
            name: 'node 2',
            type: 'process',
            position: { x: 200, y: 0 },
            size: { width: 100, height: 50 },
            expandable: false,
          },
        ],
        connectors: [],
      },
    ],
  };
}

function seedCanvas(): { canvasId: number; baseData: MultiCanvasProjectInput } {
  seedUsers();
  const now = Date.now();
  const baseData = baseProject();
  const result = db
    .prepare(
      `INSERT INTO canvases
         (name, description, visibility, is_public_to_guest, owner_id, data, version,
          created_by, created_at, updated_by, updated_at, archived)
       VALUES (?, ?, 'public', 0, NULL, ?, 1, ?, ?, ?, ?, 0)`,
    )
    .run('test', null, JSON.stringify(baseData), ALICE.id, now, ALICE.id, now);
  const canvasId = Number(result.lastInsertRowid);
  const insertMeta = db.prepare(
    `INSERT INTO nodes_meta
       (canvas_id, sheet_id, node_id, creator_id, created_at, updated_by, updated_at,
        is_deprecated, deprecated_by, deprecated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL)`,
  );
  insertMeta.run(canvasId, 's1', 't1', ALICE.id, now, ALICE.id, now);
  insertMeta.run(canvasId, 's1', 'n2', ALICE.id, now, ALICE.id, now);
  db.prepare(
    `INSERT INTO canvas_versions (canvas_id, version, data, saved_by, saved_at)
     VALUES (?, 1, ?, ?, ?)`,
  ).run(canvasId, JSON.stringify(baseData), ALICE.id, now);
  return { canvasId, baseData };
}

/** 对 t1 做修改：patch 里值为 undefined 的键 = 清除（删键） */
function withT1(
  base: MultiCanvasProjectInput,
  patch: Record<string, unknown>,
): MultiCanvasProjectInput {
  return {
    ...base,
    sheets: [
      {
        ...base.sheets[0],
        nodes: base.sheets[0].nodes.map((n) => {
          if (n.id !== 't1') return n;
          const next: Record<string, unknown> = { ...n, ...patch };
          for (const k of Object.keys(patch)) {
            if (patch[k] === undefined) delete next[k];
          }
          return next as SheetNode;
        }),
      },
    ],
  };
}

function persistedT1(canvasId: number): Record<string, unknown> {
  const row = db.prepare('SELECT data FROM canvases WHERE id=?').get(canvasId) as { data: string };
  const data = JSON.parse(row.data) as { sheets: { nodes: Record<string, unknown>[] }[] };
  const t1 = data.sheets[0].nodes.find((n) => n.id === 't1');
  assert.ok(t1, '持久化数据里必须有 t1');
  return t1;
}

function dbVersionAndData(canvasId: number): { version: number; data: string } {
  return db.prepare('SELECT version, data FROM canvases WHERE id=?').get(canvasId) as {
    version: number;
    data: string;
  };
}

describe('S0 白名单：NODE_DIFF_FIELDS 含文本框三字段', () => {
  it('三字段都在 NODE_DIFF_FIELDS 中（与 StorageNodeContentFields 的双向编译期断言一起守门）', () => {
    for (const { field } of FIELD_CASES) {
      assert.ok((NODE_DIFF_FIELDS as readonly string[]).includes(field), `${field} 应在白名单`);
    }
  });
});

for (const { field, base, v1, v2 } of FIELD_CASES) {
  describe(`S0 合并 - 文本框字段 ${field}`, () => {
    it(`1. 并发改同一字段（作者 Alice 改成 v1，管理员基于旧版改成 v2）→ 409 node_modified_both 且 field=${field}`, () => {
      const { canvasId, baseData } = seedCanvas();
      const aliceR = saveCanvas({
        id: canvasId,
        baseVersion: 1,
        data: withT1(baseData, { [field]: v1 }),
        user: ALICE,
      });
      assert.equal(aliceR.ok, true, `alice v1→v2: ${JSON.stringify(aliceR)}`);

      const result = saveCanvas({
        id: canvasId,
        baseVersion: 1,
        data: withT1(baseData, { [field]: v2 }),
        user: ADMIN,
      });
      assert.equal(result.ok, false);
      if (result.ok === false && result.error === 'conflict') {
        const c = result.conflicts?.find((x) => x.type === 'node_modified_both' && x.field === field);
        assert.ok(c, `expected node_modified_both on ${field}, got ${JSON.stringify(result.conflicts)}`);
        assert.equal(c.targetId, 't1');
      } else {
        assert.fail(`expected conflict, got ${JSON.stringify(result)}`);
      }
      // 库内仍是 v2 + Alice 的值
      assert.equal(dbVersionAndData(canvasId).version, 2);
      assert.equal(persistedT1(canvasId)[field], v1);
    });

    it(`2. 一人改 ${field}、一人改名称 → 自动合并，两处修改都在`, () => {
      const { canvasId, baseData } = seedCanvas();
      assert.equal(
        saveCanvas({ id: canvasId, baseVersion: 1, data: withT1(baseData, { [field]: v1 }), user: ALICE }).ok,
        true,
      );
      const result = saveCanvas({
        id: canvasId,
        baseVersion: 1,
        data: withT1(baseData, { name: 'renamed by admin' }),
        user: ADMIN,
      });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.ok(result.ok && result.merged);
      const t1 = persistedT1(canvasId);
      assert.equal(t1[field], v1, `${field} 的修改必须保留`);
      assert.equal(t1.name, 'renamed by admin');
    });

    it(`3. 一人清除 ${field}、一人改名称 → 自动合并，清除生效（落库后无该键）`, () => {
      const { canvasId, baseData } = seedCanvas();
      assert.equal(
        saveCanvas({ id: canvasId, baseVersion: 1, data: withT1(baseData, { [field]: undefined }), user: ALICE }).ok,
        true,
      );
      const result = saveCanvas({
        id: canvasId,
        baseVersion: 1,
        data: withT1(baseData, { name: 'renamed by admin' }),
        user: ADMIN,
      });
      assert.equal(result.ok, true, JSON.stringify(result));
      const t1 = persistedT1(canvasId);
      assert.equal(field in t1, false, `清除必须生效：${field} 不应还在 ${JSON.stringify(t1)}`);
      assert.equal(t1.name, 'renamed by admin');
      // 另外两个字段不受影响
      for (const other of FIELD_CASES) {
        if (other.field !== field) assert.equal(t1[other.field], other.base);
      }
    });

    for (const value of [v1, undefined]) {
      it(`逆序提交：先改名，后${value === undefined ? '清除' : '修改'} ${field}`, () => {
        const { canvasId, baseData } = seedCanvas();
        assert.ok(saveCanvas({
          id: canvasId, baseVersion: 1, data: withT1(baseData, { name: 'renamed' }), user: ADMIN,
        }).ok);
        const result = saveCanvas({
          id: canvasId, baseVersion: 1, data: withT1(baseData, { [field]: value }), user: ALICE,
        });
        assert.ok(result.ok && result.merged, JSON.stringify(result));
        const saved = persistedT1(canvasId);
        assert.equal(saved.name, 'renamed');
        assert.equal(saved[field], value);
        assert.equal(Object.hasOwn(saved, field), value !== undefined);
        for (const other of FIELD_CASES) {
          if (other.field !== field) assert.equal(saved[other.field], other.base);
        }
      });
    }

    it(`4. 一人清除 ${field}、一人改为另一值 → 409 冲突`, () => {
      const { canvasId, baseData } = seedCanvas();
      assert.equal(
        saveCanvas({ id: canvasId, baseVersion: 1, data: withT1(baseData, { [field]: undefined }), user: ALICE }).ok,
        true,
      );
      const result = saveCanvas({
        id: canvasId,
        baseVersion: 1,
        data: withT1(baseData, { [field]: v2 }),
        user: ADMIN,
      });
      assert.equal(result.ok, false);
      if (result.ok === false && result.error === 'conflict') {
        assert.ok(
          result.conflicts?.some((x) => x.type === 'node_modified_both' && x.field === field),
          JSON.stringify(result.conflicts),
        );
      } else {
        assert.fail(`expected conflict, got ${JSON.stringify(result)}`);
      }
    });

    // 方案 §6 合并用例 5（P1 裁定 2026-12-18）：沿用 Day 2 D3 的 N4 字段交集规则（detector.ts:155-181）——
    // 双方都改了同一字段即冲突，不比较 after 值；双方都清除同样返回 node_modified_both（409），由用户在冲突弹窗里裁决。
    it(`5. 双方都清除 ${field} → 冲突（沿用 D3 字段交集规则，§6 合并用例 5 / 待追认 P1）`, () => {
      const { canvasId, baseData } = seedCanvas();
      assert.equal(
        saveCanvas({ id: canvasId, baseVersion: 1, data: withT1(baseData, { [field]: undefined }), user: ALICE }).ok,
        true,
      );
      const result = saveCanvas({
        id: canvasId,
        baseVersion: 1,
        data: withT1(baseData, { [field]: undefined }),
        user: ADMIN,
      });
      assert.equal(result.ok, false);
      if (result.ok === false && result.error === "conflict") {
        assert.ok(
          result.conflicts?.some((x) => x.type === "node_modified_both" && x.field === field),
          JSON.stringify(result.conflicts),
        );
      } else {
        assert.fail(`expected conflict, got ${JSON.stringify(result)}`);
      }
    });

    it(`6a. 非作者 Bob 修改他人（Alice）文本框的 ${field} → 403 forbidden_modify_others_node，库内数据不变`, () => {
      const { canvasId, baseData } = seedCanvas();
      const before = dbVersionAndData(canvasId);
      const result = saveCanvas({
        id: canvasId,
        baseVersion: 1,
        data: withT1(baseData, { [field]: v1 }),
        user: BOB,
      });
      assert.equal(result.ok, false);
      assert.ok(result.ok === false && result.error === 'forbidden_modify_others_node', JSON.stringify(result));
      assert.deepEqual(dbVersionAndData(canvasId), before, '被拒后库内版本与内容必须不变');
      assert.equal(persistedT1(canvasId)[field], base);
    });

    it(`6b. 非作者 Bob 清除他人文本框的 ${field} → 403 forbidden_modify_others_node，库内数据不变`, () => {
      const { canvasId, baseData } = seedCanvas();
      const before = dbVersionAndData(canvasId);
      const result = saveCanvas({
        id: canvasId,
        baseVersion: 1,
        data: withT1(baseData, { [field]: undefined }),
        user: BOB,
      });
      assert.equal(result.ok, false);
      assert.ok(result.ok === false && result.error === 'forbidden_modify_others_node', JSON.stringify(result));
      assert.deepEqual(dbVersionAndData(canvasId), before);
      assert.equal(persistedT1(canvasId)[field], base);
    });

    it(`6c. 合并路径上：非作者 Bob 基于旧版修改他人文本框 ${field} → 403（权限先于合并）`, () => {
      const { canvasId, baseData } = seedCanvas();
      // Alice 推到 v2（改名），Bob 仍基于 v1 改 t1 的该字段
      assert.equal(
        saveCanvas({ id: canvasId, baseVersion: 1, data: withT1(baseData, { name: 'by alice' }), user: ALICE }).ok,
        true,
      );
      const before = dbVersionAndData(canvasId);
      const result = saveCanvas({
        id: canvasId,
        baseVersion: 1,
        data: withT1(baseData, { [field]: v1 }),
        user: BOB,
      });
      assert.equal(result.ok, false);
      assert.ok(result.ok === false && result.error === 'forbidden_modify_others_node', JSON.stringify(result));
      assert.deepEqual(dbVersionAndData(canvasId), before);
    });
  });
}
