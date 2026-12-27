// P4B 路由层集成测试：草稿 GET/PUT/DELETE + 配额 + 大小限制 + canRead 权限
//
// 测目标：判断点 7（配额 200 / 拒写 / 错误码）+ 隐含约束 A（2MB / 413）
//
// 测试矩阵：
// 1. 未登录 GET → 401
// 2. 未登录 PUT → 401
// 3. 未登录 DELETE → 401
// 4. GET 不存在画布 → 404 (canvas not found)
// 5. GET 没权限的画布 → 403
// 6. PUT 没权限的画布 → 403
// 7. GET 没草稿 → 404 (no_draft)
// 8. PUT 新建草稿 → 200 + savedAt + GET 返回
// 9. PUT 覆盖草稿 → 同 user_id+canvas_id 只 1 行 + base_version/saved_at 更新
// 10. PUT data 不是字符串 → 400
// 11. PUT 缺 baseVersion → 400
// 12. PUT data 超过 2MB → 413 + error="draft_too_large"
// 13. 用户已有 200 草稿 → PUT 第 201 个画布草稿返 429（覆盖现有不计入）
// 14. PUT 覆盖现有草稿不受配额限制（即使 cnt >= 200，覆盖第 200 个仍 ok）
// 15. DELETE 草稿存在 → ok=true + 后续 GET 404
// 16. DELETE 不存在草稿 → 幂等返回 ok=true
// 17. 草稿大小恰好 2MB（边界 = 限制） → 413（严格 > 拒，等于也拒）
//      实际方案是 > 上限拒；2MB 整 = 不拒。本测试改成 2MB+1 字节验证拒
// 18. 不同用户 GET 同画布 → 各自独立草稿（不串号）

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import url from 'node:url';
import express, { type Express } from 'express';
import Database from 'better-sqlite3';
import type { Database as DatabaseType } from 'better-sqlite3';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { setDbForTesting } from '../db/index.ts';
import { signToken } from '../middleware/auth.ts';
import { canvasesRouter } from './canvases.ts';
import { draftsRouter } from './drafts.ts';
import { hashPassword } from '../utils/password.ts';
import { DRAFT_QUOTA_PER_USER } from '../services/drafts.ts';
import type { UserPublic } from '../types/user.ts';

const __filename = url.fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const MIGRATIONS_DIR = path.join(__dirname, '..', 'db', 'migrations');

const ADMIN: UserPublic = { id: 1, username: 'admin', role: 'admin', nickname: 'fixture_nick' };
const ALICE: UserPublic = { id: 2, username: 'alice', role: 'user', nickname: 'fixture_nick' };
const BOB: UserPublic = { id: 3, username: 'bob', role: 'user', nickname: 'fixture_nick' };

let db: DatabaseType;
let server: Server;
let baseUrl: string;

function makeMinProject(activeSheetId = 'sheet1'): unknown {
  return {
    version: 2,
    id: 'proj1',
    name: 'Test Canvas',
    activeSheetId,
    sheets: [{ id: activeSheetId, name: 'Sheet 1', nodes: [], connectors: [] }],
  };
}

beforeEach(async () => {
  db = new Database(':memory:');
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  for (const file of files) {
    db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf-8'));
  }
  setDbForTesting(db);

  const fixedHash = await hashPassword('test_password_8plus');
  const userStmt = db.prepare(
    `INSERT INTO users (id, username, password_hash, role, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const now = Date.now();
  for (const u of [ADMIN, ALICE, BOB]) {
    userStmt.run(u.id, u.username, fixedHash, u.role, now, now);
  }

  const app: Express = express();
  // 测试用 4MB limit 让"2MB 超限"测试能跑（service 层会拒，express.json 不能先拦）
  app.use(express.json({ limit: '4mb' }));
  app.use(canvasesRouter);
  app.use(draftsRouter);
  server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const address = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  setDbForTesting(null);
  db.close();
});

function authHeader(user: UserPublic): Record<string, string> {
  return { Authorization: `Bearer ${signToken(user)}` };
}

function jsonHeader(user: UserPublic): Record<string, string> {
  return { ...authHeader(user), 'Content-Type': 'application/json' };
}

async function createPrivateCanvas(owner: UserPublic = ALICE, name = 'p1'): Promise<number> {
  const res = await fetch(`${baseUrl}/api/canvases`, {
    method: 'POST',
    headers: jsonHeader(owner),
    body: JSON.stringify({ name, visibility: 'private', data: makeMinProject() }),
  });
  assert.equal(res.status, 201);
  return ((await res.json()) as { id: number }).id;
}

const SAMPLE_DRAFT_DATA = JSON.stringify({ sheets: [{ id: 's1', nodes: [], connectors: [] }] });

describe('P4B drafts 路由契约', () => {
  it('1. 未登录 GET → 401', async () => {
    const cid = await createPrivateCanvas();
    const res = await fetch(`${baseUrl}/api/canvases/${cid}/draft`);
    assert.equal(res.status, 401);
  });

  it('2. 未登录 PUT → 401', async () => {
    const cid = await createPrivateCanvas();
    const res = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data: SAMPLE_DRAFT_DATA, baseVersion: 1 }),
    });
    assert.equal(res.status, 401);
  });

  it('3. 未登录 DELETE → 401', async () => {
    const cid = await createPrivateCanvas();
    const res = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, { method: 'DELETE' });
    assert.equal(res.status, 401);
  });

  it('4. GET 不存在画布 → 404', async () => {
    const res = await fetch(`${baseUrl}/api/canvases/99999/draft`, {
      headers: authHeader(ALICE),
    });
    assert.equal(res.status, 404);
    const body = (await res.json()) as { error: string };
    assert.equal(body.error, 'not_found');
  });

  it('5. GET 没权限的画布 → 403', async () => {
    const cid = await createPrivateCanvas(ALICE);
    const res = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      headers: authHeader(BOB),
    });
    assert.equal(res.status, 403);
  });

  it('6. PUT 没权限的画布 → 403', async () => {
    const cid = await createPrivateCanvas(ALICE);
    const res = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(BOB),
      body: JSON.stringify({ data: SAMPLE_DRAFT_DATA, baseVersion: 1 }),
    });
    assert.equal(res.status, 403);
  });

  it('7. GET 没草稿 → 404 (no_draft)', async () => {
    const cid = await createPrivateCanvas();
    const res = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      headers: authHeader(ALICE),
    });
    assert.equal(res.status, 404);
    const body = (await res.json()) as { error: string };
    assert.equal(body.error, 'no_draft');
  });

  it('8. PUT 新建草稿 → 200 + GET 返回', async () => {
    const cid = await createPrivateCanvas();
    const putRes = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: SAMPLE_DRAFT_DATA, baseVersion: 1 }),
    });
    assert.equal(putRes.status, 200);
    const putBody = (await putRes.json()) as { ok: boolean; savedAt: number };
    assert.ok(putBody.ok);
    assert.ok(typeof putBody.savedAt === 'number');

    const getRes = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      headers: authHeader(ALICE),
    });
    assert.equal(getRes.status, 200);
    const getBody = (await getRes.json()) as { draft: { data: string; baseVersion: number; savedAt: number } };
    assert.equal(getBody.draft.data, SAMPLE_DRAFT_DATA);
    assert.equal(getBody.draft.baseVersion, 1);
  });

  it('9. PUT 覆盖草稿 → 同主键只 1 行 + 字段更新', async () => {
    const cid = await createPrivateCanvas();
    await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: SAMPLE_DRAFT_DATA, baseVersion: 1 }),
    });
    await new Promise((r) => setTimeout(r, 5));
    const newData = JSON.stringify({ sheets: [{ id: 's2' }] });
    await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: newData, baseVersion: 2 }),
    });

    const cnt = db.prepare(`SELECT COUNT(*) AS cnt FROM drafts`).get() as { cnt: number };
    assert.equal(cnt.cnt, 1, '同主键 upsert 应只有 1 行');

    const getRes = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      headers: authHeader(ALICE),
    });
    const getBody = (await getRes.json()) as { draft: { data: string; baseVersion: number } };
    assert.equal(getBody.draft.data, newData);
    assert.equal(getBody.draft.baseVersion, 2);
  });

  it('10. PUT data 不是字符串 → 400', async () => {
    const cid = await createPrivateCanvas();
    const res = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: { foo: 'bar' }, baseVersion: 1 }),
    });
    assert.equal(res.status, 400);
  });

  it('11. PUT 缺 baseVersion → 400', async () => {
    const cid = await createPrivateCanvas();
    const res = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: SAMPLE_DRAFT_DATA }),
    });
    assert.equal(res.status, 400);
  });

  it('12. PUT data 超过 2MB → 413 + error="draft_too_large"', async () => {
    const cid = await createPrivateCanvas();
    // 2MB + 1 字节 ASCII；service 层 Buffer.byteLength = 字符长度
    const overLimit = 'a'.repeat(2 * 1024 * 1024 + 1);
    const res = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: overLimit, baseVersion: 1 }),
    });
    assert.equal(res.status, 413);
    const body = (await res.json()) as { error: string };
    assert.equal(body.error, 'draft_too_large');
  });

  it('13. 用户 200 个草稿 → 第 201 个 PUT 返 429', async () => {
    // 直接 INSERT 200 个画布 + 200 个 ALICE 草稿
    const insertCanvas = db.prepare(
      `INSERT INTO canvases (id, name, visibility, is_public_to_guest, owner_id, data, version,
        created_by, created_at, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertDraft = db.prepare(
      `INSERT INTO drafts (user_id, canvas_id, data, base_version, saved_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    const now = Date.now();
    for (let i = 1; i <= DRAFT_QUOTA_PER_USER; i++) {
      insertCanvas.run(
        i + 100,
        `c${i}`,
        'private',
        0,
        ALICE.id,
        JSON.stringify(makeMinProject()),
        1,
        ALICE.id,
        now,
        ALICE.id,
        now,
      );
      insertDraft.run(ALICE.id, i + 100, SAMPLE_DRAFT_DATA, 1, now + i);
    }
    // 第 201 个画布
    const newCid = await createPrivateCanvas(ALICE, 'overflow');
    const res = await fetch(`${baseUrl}/api/canvases/${newCid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: SAMPLE_DRAFT_DATA, baseVersion: 1 }),
    });
    assert.equal(res.status, 429);
    const body = (await res.json()) as { error: string };
    assert.equal(body.error, 'draft_quota_exceeded');
  });

  it('14. PUT 覆盖现有草稿不受配额限制', async () => {
    // 200 个草稿 + 覆盖第 1 个
    const insertCanvas = db.prepare(
      `INSERT INTO canvases (id, name, visibility, is_public_to_guest, owner_id, data, version,
        created_by, created_at, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertDraft = db.prepare(
      `INSERT INTO drafts (user_id, canvas_id, data, base_version, saved_at)
       VALUES (?, ?, ?, ?, ?)`,
    );
    const now = Date.now();
    for (let i = 1; i <= DRAFT_QUOTA_PER_USER; i++) {
      insertCanvas.run(
        i + 200,
        `c${i}`,
        'private',
        0,
        ALICE.id,
        JSON.stringify(makeMinProject()),
        1,
        ALICE.id,
        now,
        ALICE.id,
        now,
      );
      insertDraft.run(ALICE.id, i + 200, SAMPLE_DRAFT_DATA, 1, now + i);
    }
    // 覆盖第一个画布的草稿（同主键）
    const res = await fetch(`${baseUrl}/api/canvases/201/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: JSON.stringify({ updated: true }), baseVersion: 2 }),
    });
    assert.equal(res.status, 200);
  });

  it('15. DELETE 草稿存在 → ok + 后续 GET 404', async () => {
    const cid = await createPrivateCanvas();
    await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: SAMPLE_DRAFT_DATA, baseVersion: 1 }),
    });
    const delRes = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'DELETE',
      headers: authHeader(ALICE),
    });
    assert.equal(delRes.status, 200);

    const getRes = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      headers: authHeader(ALICE),
    });
    assert.equal(getRes.status, 404);
  });

  it('16. DELETE 不存在草稿 → 幂等 ok', async () => {
    const cid = await createPrivateCanvas();
    const res = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'DELETE',
      headers: authHeader(ALICE),
    });
    assert.equal(res.status, 200);
  });

  it('17b. PUT data 非合法 JSON → 400 draft_corrupted（codex P4 二审 #8）', async () => {
    const cid = await createPrivateCanvas();
    const res = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: 'not-a-json-{', baseVersion: 1 }),
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: string };
    assert.equal(body.error, 'draft_corrupted');
  });

  it('17. 不同用户对同画布草稿独立', async () => {
    // ALICE 和 admin 都对 ADMIN 的 public 画布存草稿（ADMIN canRead 通过 admin / ALICE 通过 public）
    // 但 POST visibility=public 被拒，所以直接 db 造一个 public 画布
    const now = Date.now();
    db.prepare(
      `INSERT INTO canvases (id, name, visibility, is_public_to_guest, owner_id, data, version,
        created_by, created_at, updated_by, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(500, 'shared', 'public', 0, ADMIN.id, JSON.stringify(makeMinProject()), 1,
      ADMIN.id, now, ADMIN.id, now);

    const aliceData = JSON.stringify({ owner: 'alice' });
    const adminData = JSON.stringify({ owner: 'admin' });
    await fetch(`${baseUrl}/api/canvases/500/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: aliceData, baseVersion: 1 }),
    });
    await fetch(`${baseUrl}/api/canvases/500/draft`, {
      method: 'PUT',
      headers: jsonHeader(ADMIN),
      body: JSON.stringify({ data: adminData, baseVersion: 1 }),
    });

    const aliceRes = await fetch(`${baseUrl}/api/canvases/500/draft`, {
      headers: authHeader(ALICE),
    });
    const adminRes = await fetch(`${baseUrl}/api/canvases/500/draft`, {
      headers: authHeader(ADMIN),
    });
    const aliceBody = (await aliceRes.json()) as { draft: { data: string } };
    const adminBody = (await adminRes.json()) as { draft: { data: string } };
    assert.equal(aliceBody.draft.data, aliceData);
    assert.equal(adminBody.draft.data, adminData);
  });

  it('18. 同代次乱序 PUT（先到 seq=2 的 B，晚到 seq=1 的 A）→ 服务端事务内忽略旧序号，最终保留 B', async () => {
    const cid = await createPrivateCanvas(ALICE, 'seq-order');
    const dataA = JSON.stringify({ snapshot: 'A' });
    const dataB = JSON.stringify({ snapshot: 'B' });
    const dataC = JSON.stringify({ snapshot: 'C' });

    const resB = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: dataB, baseVersion: 1, clientGen: 100, clientSeq: 2 }),
    });
    assert.equal(resB.status, 200);
    const bodyB = (await resB.json()) as { ok: boolean; staleIgnored?: boolean };
    assert.equal(bodyB.ok, true);
    assert.equal(bodyB.staleIgnored, undefined);

    // 迟到的旧请求 seq=1 到达 → 返回 200 staleIgnored=true，不覆盖 SQLite 中的 B
    const resLateA = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: dataA, baseVersion: 1, clientGen: 100, clientSeq: 1 }),
    });
    assert.equal(resLateA.status, 200);
    const bodyLateA = (await resLateA.json()) as { ok: boolean; staleIgnored?: boolean };
    assert.equal(bodyLateA.staleIgnored, true);

    const getAfterLate = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      headers: authHeader(ALICE),
    });
    const afterLate = (await getAfterLate.json()) as { draft: { data: string } };
    assert.equal(afterLate.draft.data, dataB, 'late seq=1 must not overwrite newer seq=2');

    // 更新序号 seq=3 到达 → 正常覆盖
    const resC = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: dataC, baseVersion: 1, clientGen: 100, clientSeq: 3 }),
    });
    assert.equal(resC.status, 200);
    const getAfterC = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      headers: authHeader(ALICE),
    });
    const afterC = (await getAfterC.json()) as { draft: { data: string } };
    assert.equal(afterC.draft.data, dataC);
  });

  it('19. 跨页面重载乱序 PUT（新页 gen=200 先落 B，旧页延迟 keepalive gen=100 后到 A）→ 忽略旧代次保留 B（五审 Codex R1）', async () => {
    const cid = await createPrivateCanvas(ALICE, 'cross-reload');
    const dataOld = JSON.stringify({ from: 'old-tab' });
    const dataNew = JSON.stringify({ from: 'reloaded-tab' });

    const resNew = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: dataNew, baseVersion: 1, clientGen: 200, clientSeq: 1 }),
    });
    assert.equal(resNew.status, 200);

    const resOld = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: dataOld, baseVersion: 1, clientGen: 100, clientSeq: 99 }),
    });
    assert.equal(resOld.status, 200);
    const bodyOld = (await resOld.json()) as { ok: boolean; staleIgnored?: boolean };
    assert.equal(bodyOld.staleIgnored, true);

    const getRes = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      headers: authHeader(ALICE),
    });
    const body = (await getRes.json()) as { draft: { data: string } };
    assert.equal(body.draft.data, dataNew);
  });

  it('20. 主版本保存 DELETE 推进水位后，更早发出的在途 PUT 晚到不得复活已删草稿，新写正常放行（五审 Codex R1）', async () => {
    const cid = await createPrivateCanvas(ALICE, 'delete-fence');
    const staleData = JSON.stringify({ snapshot: 'stale-before-save' });
    const freshData = JSON.stringify({ snapshot: 'fresh-after-save' });

    const delRes = await fetch(`${baseUrl}/api/canvases/${cid}/draft?clientGen=200&clientSeq=2`, {
      method: 'DELETE',
      headers: authHeader(ALICE),
    });
    assert.equal(delRes.status, 200);

    // 晚到的旧 PUT (gen=200, seq=1) 被防复活水位拦截
    const stalePut = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: staleData, baseVersion: 1, clientGen: 200, clientSeq: 1 }),
    });
    assert.equal(stalePut.status, 200);
    const staleBody = (await stalePut.json()) as { ok: boolean; staleIgnored?: boolean };
    assert.equal(staleBody.staleIgnored, true);

    const getAfterStale = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      headers: authHeader(ALICE),
    });
    assert.equal(getAfterStale.status, 404, 'stale PUT must not resurrect deleted draft');

    // 保存后的新编辑 (gen=200, seq=3) 正常落库
    const freshPut = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: freshData, baseVersion: 2, clientGen: 200, clientSeq: 3 }),
    });
    assert.equal(freshPut.status, 200);
    const getAfterFresh = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      headers: authHeader(ALICE),
    });
    assert.equal(getAfterFresh.status, 200);
    const freshBody = (await getAfterFresh.json()) as { draft: { data: string } };
    assert.equal(freshBody.draft.data, freshData);
  });

  it('21. 延迟到达的旧 DELETE（同代次旧序号 + 跨代次旧页）均被事务内水位拦截，不得删除较新草稿（六审 Codex R1 + Claude R2）', async () => {
    const cid = await createPrivateCanvas(ALICE, 'stale-delete');
    const newerData = JSON.stringify({ snapshot: 'newer-v3' });

    const putRes = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: newerData, baseVersion: 2, clientGen: 200, clientSeq: 3 }),
    });
    assert.equal(putRes.status, 200);

    // 同代次延迟旧 DELETE (gen=200, seq=2)
    const staleDelSameGen = await fetch(`${baseUrl}/api/canvases/${cid}/draft?clientGen=200&clientSeq=2`, {
      method: 'DELETE',
      headers: authHeader(ALICE),
    });
    assert.equal(staleDelSameGen.status, 200);
    const body1 = (await staleDelSameGen.json()) as {
      ok: boolean;
      staleIgnored?: boolean;
      currentWatermark?: { clientGen: number; clientSeq: number };
    };
    assert.equal(body1.staleIgnored, true);
    assert.deepEqual(body1.currentWatermark, { clientGen: 200, clientSeq: 3 });

    // 跨代次延迟旧 DELETE (gen=100, seq=9)
    const staleDelOldGen = await fetch(`${baseUrl}/api/canvases/${cid}/draft?clientGen=100&clientSeq=9`, {
      method: 'DELETE',
      headers: authHeader(ALICE),
    });
    assert.equal(staleDelOldGen.status, 200);
    const body2 = (await staleDelOldGen.json()) as { ok: boolean; staleIgnored?: boolean };
    assert.equal(body2.staleIgnored, true);

    // 较新草稿仍完好保留
    const getRes = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      headers: authHeader(ALICE),
    });
    assert.equal(getRes.status, 200);
    const got = (await getRes.json()) as { draft: { data: string } };
    assert.equal(got.draft.data, newerData);
  });

  it('22. 存活旧标签页被 staleIgnored 后按 currentWatermark 提升代次重发，最终正常落库（六审 Claude R1 + Codex R2）', async () => {
    const cid = await createPrivateCanvas(ALICE, 'alive-tab-promote');
    const tabBData = JSON.stringify({ tab: 'B' });
    const tabAData = JSON.stringify({ tab: 'A-after-B' });

    await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: tabBData, baseVersion: 1, clientGen: 200, clientSeq: 1 }),
    });

    // 存活旧页 A (gen=100) 首次 PUT 被忽略并拿到 currentWatermark
    const ignoredRes = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: tabAData, baseVersion: 1, clientGen: 100, clientSeq: 2 }),
    });
    assert.equal(ignoredRes.status, 200);
    const ignoredBody = (await ignoredRes.json()) as {
      staleIgnored?: boolean;
      currentWatermark?: { clientGen: number; clientSeq: number };
    };
    assert.equal(ignoredBody.staleIgnored, true);
    assert.deepEqual(ignoredBody.currentWatermark, { clientGen: 200, clientSeq: 1 });

    // 存活旧页 A 提升代次至 currentWatermark.clientGen + 1 重发 → 成功落库
    const promotedGen = ignoredBody.currentWatermark!.clientGen + 1;
    const retryRes = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: tabAData, baseVersion: 1, clientGen: promotedGen, clientSeq: 1 }),
    });
    assert.equal(retryRes.status, 200);
    const retryBody = (await retryRes.json()) as { ok: boolean; staleIgnored?: boolean };
    assert.equal(retryBody.staleIgnored, undefined);

    const getRes = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      headers: authHeader(ALICE),
    });
    const got = (await getRes.json()) as { draft: { data: string } };
    assert.equal(got.draft.data, tabAData);
  });

  it('23. 建立水位后，未刷新旧客户端的无标记 PUT/DELETE 返回 409 stale_draft_client（六审 Codex R3）', async () => {
    const cid = await createPrivateCanvas(ALICE, 'untagged-reject');
    const modernData = JSON.stringify({ client: 'modern' });
    const legacyData = JSON.stringify({ client: 'legacy' });

    const res1 = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: modernData, baseVersion: 1, clientGen: 300, clientSeq: 1 }),
    });
    assert.equal(res1.status, 200);

    const untaggedPut = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: legacyData, baseVersion: 1 }),
    });
    assert.equal(untaggedPut.status, 409);
    const putErr = (await untaggedPut.json()) as { error: string };
    assert.equal(putErr.error, 'stale_draft_client');

    const untaggedDel = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'DELETE',
      headers: authHeader(ALICE),
    });
    assert.equal(untaggedDel.status, 409);

    const getRes = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      headers: authHeader(ALICE),
    });
    assert.equal(getRes.status, 200);
    const got = (await getRes.json()) as { draft: { data: string } };
    assert.equal(got.draft.data, modernData);
  });

  it('24. 写代次水位持久化在 SQLite draft_write_watermarks 表，与草稿同事务提交（七审 Codex R4：重启不丢）', async () => {
    const cid = await createPrivateCanvas(ALICE, 'durable-watermark');
    const data = JSON.stringify({ durable: true });

    const putRes = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data, baseVersion: 1, clientGen: 500, clientSeq: 7 }),
    });
    assert.equal(putRes.status, 200);

    const row = db
      .prepare('SELECT client_gen, client_seq FROM draft_write_watermarks WHERE user_id=? AND canvas_id=?')
      .get(ALICE.id, cid) as { client_gen: number; client_seq: number } | undefined;
    assert.deepEqual(row, { client_gen: 500, client_seq: 7 });

    const delRes = await fetch(`${baseUrl}/api/canvases/${cid}/draft?clientGen=500&clientSeq=8`, {
      method: 'DELETE',
      headers: authHeader(ALICE),
    });
    assert.equal(delRes.status, 200);

    const rowAfterDel = db
      .prepare('SELECT client_gen, client_seq FROM draft_write_watermarks WHERE user_id=? AND canvas_id=?')
      .get(ALICE.id, cid) as { client_gen: number; client_seq: number } | undefined;
    assert.deepEqual(rowAfterDel, { client_gen: 500, client_seq: 8 });
  });

  it('25. 模拟 PM2 重启（关闭并重开真实 SQLite 文件库）后，水位依然生效拦截过期 PUT/DELETE 与无标记请求', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-wm-restart-'));
    const dbFile = path.join(tmpDir, 'test.sqlite');
    const prevDb = db;
    const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    const now = Date.now();
    const fixedHash = await hashPassword('test_password_8plus');

    let diskDb1: Database.Database | null = null;
    let diskDb2: Database.Database | null = null;
    try {
      diskDb1 = new Database(dbFile);
      for (const file of files) {
        diskDb1.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf-8'));
      }
      diskDb1
        .prepare(
          `INSERT INTO users (id, username, password_hash, role, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(ALICE.id, ALICE.username, fixedHash, ALICE.role, now, now);
      diskDb1
        .prepare(
          `INSERT INTO canvases (id, name, visibility, is_public_to_guest, owner_id, data, version,
            created_by, created_at, updated_by, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(601, 'restart-test', 'private', 0, ALICE.id, JSON.stringify(makeMinProject()), 1,
          ALICE.id, now, ALICE.id, now);
      setDbForTesting(diskDb1);

      const newerData = JSON.stringify({ after: 'before-restart' });
      const put1 = await fetch(`${baseUrl}/api/canvases/601/draft`, {
        method: 'PUT',
        headers: jsonHeader(ALICE),
        body: JSON.stringify({ data: newerData, baseVersion: 1, clientGen: 800, clientSeq: 2 }),
      });
      assert.equal(put1.status, 200);

      // 关闭数据库并重新打开，模拟 PM2 进程重启
      diskDb1.close();
      diskDb1 = null;
      diskDb2 = new Database(dbFile);
      setDbForTesting(diskDb2);

      // 重启后过期 PUT、无标记 PUT、过期 DELETE、无标记 DELETE 均被拦截，草稿保持不变（九审 Codex R4）
      const stalePut = await fetch(`${baseUrl}/api/canvases/601/draft`, {
        method: 'PUT',
        headers: jsonHeader(ALICE),
        body: JSON.stringify({ data: JSON.stringify({ stale: true }), baseVersion: 1, clientGen: 700, clientSeq: 9 }),
      });
      assert.equal(stalePut.status, 200);
      assert.equal(((await stalePut.json()) as { staleIgnored?: boolean }).staleIgnored, true);

      const untaggedPut = await fetch(`${baseUrl}/api/canvases/601/draft`, {
        method: 'PUT',
        headers: jsonHeader(ALICE),
        body: JSON.stringify({ data: JSON.stringify({ legacy: true }), baseVersion: 1 }),
      });
      assert.equal(untaggedPut.status, 409);

      const staleDel = await fetch(`${baseUrl}/api/canvases/601/draft?clientGen=700&clientSeq=9`, {
        method: 'DELETE',
        headers: authHeader(ALICE),
      });
      assert.equal(staleDel.status, 200);
      assert.equal(((await staleDel.json()) as { staleIgnored?: boolean }).staleIgnored, true);

      const untaggedDel = await fetch(`${baseUrl}/api/canvases/601/draft`, {
        method: 'DELETE',
        headers: authHeader(ALICE),
      });
      assert.equal(untaggedDel.status, 409);

      const getAfter = await fetch(`${baseUrl}/api/canvases/601/draft`, {
        headers: authHeader(ALICE),
      });
      assert.equal(((await getAfter.json()) as { draft: { data: string } }).draft.data, newerData);

      // 合法 DELETE 推进水位至 (800,3) 并再次模拟重启 → 旧 PUT (800,2) 依然无法复活已删草稿
      const validDel = await fetch(`${baseUrl}/api/canvases/601/draft?clientGen=800&clientSeq=3`, {
        method: 'DELETE',
        headers: authHeader(ALICE),
      });
      assert.equal(validDel.status, 200);
      diskDb2.close();
      diskDb2 = new Database(dbFile);
      setDbForTesting(diskDb2);

      const resurrectPut = await fetch(`${baseUrl}/api/canvases/601/draft`, {
        method: 'PUT',
        headers: jsonHeader(ALICE),
        body: JSON.stringify({ data: newerData, baseVersion: 1, clientGen: 800, clientSeq: 2 }),
      });
      assert.equal(resurrectPut.status, 200);
      assert.equal(((await resurrectPut.json()) as { staleIgnored?: boolean }).staleIgnored, true);

      const getAfterRestartDel = await fetch(`${baseUrl}/api/canvases/601/draft`, {
        headers: authHeader(ALICE),
      });
      assert.equal(getAfterRestartDel.status, 404);
    } finally {
      setDbForTesting(prevDb);
      if (diskDb1) diskDb1.close();
      if (diskDb2) diskDb2.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('26. 条件删除 matchOwnGen=1：高代次页 A(gen=200) 保存清理时，绝不误删低代次页 B(gen=100) 刚写入的草稿（九审 Codex R1 + Claude R1）', async () => {
    const cid = await createPrivateCanvas(ALICE, 'match-own-gen');
    const dataB = JSON.stringify({ from: 'tab-B-gen-100' });
    const dataA = JSON.stringify({ from: 'tab-A-gen-200' });

    // 低代次页 B (gen=100, seq=2) 先成功写入草稿
    const putB = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: dataB, baseVersion: 1, clientGen: 100, clientSeq: 2 }),
    });
    assert.equal(putB.status, 200);

    // 高代次页 A (gen=200, seq=1) 主保存后发出 matchOwnGen=1 清理 → 发现草稿属 gen=100，返回 staleIgnored 且保留 B 草稿
    const delA = await fetch(`${baseUrl}/api/canvases/${cid}/draft?clientGen=200&clientSeq=1&matchOwnGen=1`, {
      method: 'DELETE',
      headers: authHeader(ALICE),
    });
    assert.equal(delA.status, 200);
    const delABody = (await delA.json()) as {
      ok: boolean;
      staleIgnored?: boolean;
      currentWatermark?: { clientGen: number; clientSeq: number };
    };
    assert.equal(delABody.staleIgnored, true);
    assert.deepEqual(delABody.currentWatermark, { clientGen: 100, clientSeq: 2 });

    const getAfterA = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      headers: authHeader(ALICE),
    });
    assert.equal(getAfterA.status, 200);
    assert.equal(((await getAfterA.json()) as { draft: { data: string } }).draft.data, dataB);

    // 当 A 自己写入草稿 (200,2) 后再保存清理 (200,3, matchOwnGen=1) → 正常删除 A 自己的草稿且防止旧 (200,2) 复活
    const putA = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: dataA, baseVersion: 1, clientGen: 200, clientSeq: 2 }),
    });
    assert.equal(putA.status, 200);

    const delOwnA = await fetch(`${baseUrl}/api/canvases/${cid}/draft?clientGen=200&clientSeq=3&matchOwnGen=1`, {
      method: 'DELETE',
      headers: authHeader(ALICE),
    });
    assert.equal(delOwnA.status, 200);
    assert.equal(((await delOwnA.json()) as { staleIgnored?: boolean }).staleIgnored, undefined);

    const getFinal = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      headers: authHeader(ALICE),
    });
    assert.equal(getFinal.status, 404);
  });
});
