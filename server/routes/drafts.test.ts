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

  it('18. 同客户端乱序 PUT（先到 seq=2 的 B，晚到 seq=1 的 A）→ 服务端事务内按 draft_client_fences 拦截，保留 B', async () => {
    const cid = await createPrivateCanvas(ALICE, 'seq-order');
    const dataA = JSON.stringify({ snapshot: 'A' });
    const dataB = JSON.stringify({ snapshot: 'B' });
    const dataC = JSON.stringify({ snapshot: 'C' });

    const resB = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: dataB, baseVersion: 1, clientId: 'tab_a', clientSeq: 2, expectedRevision: 0 }),
    });
    assert.equal(resB.status, 200);
    const bodyB = (await resB.json()) as { ok: boolean; revision: number; staleIgnored?: boolean };
    assert.equal(bodyB.ok, true);
    assert.equal(bodyB.revision, 1);
    assert.equal(bodyB.staleIgnored, undefined);

    // 迟到的旧请求 seq=1 到达 → 返回 200 staleIgnored=true，不覆盖 SQLite 中的 B
    const resLateA = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: dataA, baseVersion: 1, clientId: 'tab_a', clientSeq: 1, expectedRevision: 1 }),
    });
    assert.equal(resLateA.status, 200);
    const bodyLateA = (await resLateA.json()) as { staleIgnored?: boolean; currentRevision?: number };
    assert.equal(bodyLateA.staleIgnored, true);
    assert.equal(bodyLateA.currentRevision, 1);

    const getAfterLate = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      headers: authHeader(ALICE),
    });
    const afterLate = (await getAfterLate.json()) as { draft: { data: string; revision: number } };
    assert.equal(afterLate.draft.data, dataB);
    assert.equal(afterLate.draft.revision, 1);

    // 更新序号 seq=3 + expectedRevision=1 到达 → 正常覆盖并递增 revision=2
    const resC = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: dataC, baseVersion: 1, clientId: 'tab_a', clientSeq: 3, expectedRevision: 1 }),
    });
    assert.equal(resC.status, 200);
    const bodyC = (await resC.json()) as { revision: number };
    assert.equal(bodyC.revision, 2);
  });

  it('19. 跨重载/双标签页 CAS（新页先落 B 推至 rev=1，旧页延迟 keepalive expectedRevision=0 后到 A）→ 拦截保留 B', async () => {
    const cid = await createPrivateCanvas(ALICE, 'cross-reload');
    const dataOld = JSON.stringify({ from: 'old-tab' });
    const dataNew = JSON.stringify({ from: 'reloaded-tab' });

    const resNew = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: dataNew, baseVersion: 1, clientId: 'tab_new', clientSeq: 1, expectedRevision: 0 }),
    });
    assert.equal(resNew.status, 200);
    assert.equal(((await resNew.json()) as { revision: number }).revision, 1);

    const resOld = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: dataOld, baseVersion: 1, clientId: 'tab_old', clientSeq: 5, expectedRevision: 0 }),
    });
    assert.equal(resOld.status, 200);
    const bodyOld = (await resOld.json()) as { staleIgnored?: boolean; currentRevision?: number };
    assert.equal(bodyOld.staleIgnored, true);
    assert.equal(bodyOld.currentRevision, 1);

    const getRes = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      headers: authHeader(ALICE),
    });
    assert.equal(((await getRes.json()) as { draft: { data: string } }).draft.data, dataNew);
  });

  it('20. 十审 Codex R1：条件 DELETE 跳过他页草稿时仍在同事务推进本端防复活栅栏，迟到旧 PUT 无法覆盖他页，他页后续编辑仍可保存', async () => {
    const cid = await createPrivateCanvas(ALICE, 'fence-skip-other-owner');
    const dataB1 = JSON.stringify({ owner: 'B-v1' });
    const dataB2 = JSON.stringify({ owner: 'B-v2' });
    const staleA = JSON.stringify({ owner: 'A-stale-keepalive' });

    // 标签页 B 先写入草稿 (rev=1, owner=tab_b)
    const putB1 = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: dataB1, baseVersion: 1, clientId: 'tab_b', clientSeq: 1, expectedRevision: 0 }),
    });
    assert.equal(putB1.status, 200);

    // 标签页 A 主保存发出条件 DELETE (tab_a, seq=2, matchOwnOrExpected=1) → 发现草稿属 tab_b，跳过删除但推进 tab_a 栅栏至 2
    const delA = await fetch(`${baseUrl}/api/canvases/${cid}/draft?clientId=tab_a&clientSeq=2&matchOwnOrExpected=1`, {
      method: 'DELETE',
      headers: authHeader(ALICE),
    });
    assert.equal(delA.status, 200);
    assert.equal(((await delA.json()) as { staleIgnored?: boolean }).staleIgnored, true);

    // 迟到的 A 旧 keepalive PUT (tab_a, seq=1) 到达 → 命中 tab_a 栅栏 1<=2 被拦截，绝不覆盖 B
    const latePutA = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: staleA, baseVersion: 1, clientId: 'tab_a', clientSeq: 1, expectedRevision: 1 }),
    });
    assert.equal(latePutA.status, 200);
    assert.equal(((await latePutA.json()) as { staleIgnored?: boolean }).staleIgnored, true);

    const getMid = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      headers: authHeader(ALICE),
    });
    assert.equal(((await getMid.json()) as { draft: { data: string } }).draft.data, dataB1);

    // B 自己的后续合法编辑 (tab_b, seq=2, expectedRevision=1) 照常成功
    const putB2 = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: dataB2, baseVersion: 1, clientId: 'tab_b', clientSeq: 2, expectedRevision: 1 }),
    });
    assert.equal(putB2.status, 200);
    assert.equal(((await putB2.json()) as { revision: number }).revision, 2);
  });

  it('21. 十审 Codex R2：存量无主草稿（无 draft_revisions 行）受条件删除保护，不被未接管它的新页主保存误删', async () => {
    const cid = await createPrivateCanvas(ALICE, 'legacy-unowned-draft');
    const legacyData = JSON.stringify({ legacy: 'pre-migration' });

    // 旧端无标记写入（不创建 draft_revisions 行）
    const legacyPut = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: legacyData, baseVersion: 1 }),
    });
    assert.equal(legacyPut.status, 200);

    // 新页未恢复该存量草稿，主保存发 matchOwnOrExpected=1（不带 expectedRevision=0）→ 必须保留存量无主草稿
    const delUnadopted = await fetch(`${baseUrl}/api/canvases/${cid}/draft?clientId=tab_new&clientSeq=1&matchOwnOrExpected=1`, {
      method: 'DELETE',
      headers: authHeader(ALICE),
    });
    assert.equal(delUnadopted.status, 200);
    assert.equal(((await delUnadopted.json()) as { staleIgnored?: boolean }).staleIgnored, true);

    const getAfter = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      headers: authHeader(ALICE),
    });
    assert.equal(getAfter.status, 200);
    assert.equal(((await getAfter.json()) as { draft: { data: string } }).draft.data, legacyData);
  });

  it('22. 十审 Claude R1：刷新后恢复草稿并立即主保存 → 携带接管的 expectedRevision 精准清理，他页更新后则保留他页草稿', async () => {
    const cid = await createPrivateCanvas(ALICE, 'recover-then-save');
    const draft1 = JSON.stringify({ step: 1 });
    const draft2 = JSON.stringify({ step: 2 });

    // 页 1 写入草稿 → rev=1
    await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: draft1, baseVersion: 1, clientId: 'tab_1', clientSeq: 1, expectedRevision: 0 }),
    });

    // 页 2 GET 拿到 rev=1 并恢复接管；未触发首次 PUT 前立即主保存 → matchOwnOrExpected=1&expectedRevision=1 成功删除
    const get1 = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, { headers: authHeader(ALICE) });
    const g1 = (await get1.json()) as { draft: { revision: number } };
    assert.equal(g1.draft.revision, 1);

    const delRecovered = await fetch(
      `${baseUrl}/api/canvases/${cid}/draft?clientId=tab_2&clientSeq=1&matchOwnOrExpected=1&expectedRevision=${g1.draft.revision}`,
      { method: 'DELETE', headers: authHeader(ALICE) },
    );
    assert.equal(delRecovered.status, 200);
    const delBody = (await delRecovered.json()) as { revision: number; staleIgnored?: boolean };
    assert.equal(delBody.staleIgnored, undefined);
    assert.equal(delBody.revision, 2);

    const get404 = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, { headers: authHeader(ALICE) });
    assert.equal(get404.status, 404);
    assert.equal(((await get404.json()) as { revision: number }).revision, 2);

    // 反向场景：页 1 写 rev=3，页 2 接管 rev=3 后，页 1 又更新到 rev=4 → 页 2 用 expectedRevision=3 保存不得删除 rev=4
    await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: draft1, baseVersion: 1, clientId: 'tab_1', clientSeq: 2, expectedRevision: 2 }),
    });
    await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: draft2, baseVersion: 1, clientId: 'tab_1', clientSeq: 3, expectedRevision: 3 }),
    });
    const delStaleRecover = await fetch(
      `${baseUrl}/api/canvases/${cid}/draft?clientId=tab_2&clientSeq=2&matchOwnOrExpected=1&expectedRevision=3`,
      { method: 'DELETE', headers: authHeader(ALICE) },
    );
    assert.equal(delStaleRecover.status, 200);
    assert.equal(((await delStaleRecover.json()) as { staleIgnored?: boolean }).staleIgnored, true);

    const getStillDraft2 = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, { headers: authHeader(ALICE) });
    assert.equal(((await getStillDraft2.json()) as { draft: { data: string } }).draft.data, draft2);
  });

  it('23. 十审 Codex R3 + Claude R3：恢复弹窗停留期间他页更新草稿，点「放弃草稿」按 expectedRevision 拦截不删未见新草稿', async () => {
    const cid = await createPrivateCanvas(ALICE, 'discard-cas');
    const seenDraft = JSON.stringify({ seen: true });
    const unseenNewer = JSON.stringify({ seen: false, newer: true });

    await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: seenDraft, baseVersion: 1, clientId: 'tab_b', clientSeq: 1, expectedRevision: 0 }),
    });
    // 弹窗打开看到 rev=1；停留期间 tab_b 更新到 rev=2
    await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: unseenNewer, baseVersion: 1, clientId: 'tab_b', clientSeq: 2, expectedRevision: 1 }),
    });

    // tab_a 确认放弃弹窗所见的 rev=1 → 返回 staleIgnored=true, currentRevision=2，保留未见新草稿
    const discardOld = await fetch(
      `${baseUrl}/api/canvases/${cid}/draft?clientId=tab_a&clientSeq=1&expectedRevision=1`,
      { method: 'DELETE', headers: authHeader(ALICE) },
    );
    assert.equal(discardOld.status, 200);
    const discBody = (await discardOld.json()) as { staleIgnored?: boolean; currentRevision?: number };
    assert.equal(discBody.staleIgnored, true);
    assert.equal(discBody.currentRevision, 2);

    const getRes = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, { headers: authHeader(ALICE) });
    assert.equal(((await getRes.json()) as { draft: { data: string } }).draft.data, unseenNewer);
  });

  it('24. 建立修订记录后，未刷新旧客户端的无标记 PUT/DELETE 返回 409 stale_draft_client', async () => {
    const cid = await createPrivateCanvas(ALICE, 'untagged-reject');
    const modernData = JSON.stringify({ client: 'modern' });

    const res1 = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: modernData, baseVersion: 1, clientId: 'tab_modern', clientSeq: 1, expectedRevision: 0 }),
    });
    assert.equal(res1.status, 200);

    const untaggedPut = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: JSON.stringify({ legacy: 1 }), baseVersion: 1 }),
    });
    assert.equal(untaggedPut.status, 409);
    assert.equal(((await untaggedPut.json()) as { error: string }).error, 'stale_draft_client');

    const untaggedDel = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'DELETE',
      headers: authHeader(ALICE),
    });
    assert.equal(untaggedDel.status, 409);
  });

  it('25. 模拟 PM2 重启（关闭并重开真实 SQLite 文件库）后，修订号与单端栅栏持续生效拦截过期 PUT/DELETE 与复活请求', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-rev-restart-'));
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
        body: JSON.stringify({ data: newerData, baseVersion: 1, clientId: 'tab_r1', clientSeq: 2, expectedRevision: 0 }),
      });
      assert.equal(put1.status, 200);

      // 模拟 PM2 进程重启：关闭并重新打开 SQLite 文件库
      diskDb1.close();
      diskDb1 = null;
      diskDb2 = new Database(dbFile);
      setDbForTesting(diskDb2);

      const stalePut = await fetch(`${baseUrl}/api/canvases/601/draft`, {
        method: 'PUT',
        headers: jsonHeader(ALICE),
        body: JSON.stringify({ data: JSON.stringify({ stale: true }), baseVersion: 1, clientId: 'tab_r1', clientSeq: 1, expectedRevision: 1 }),
      });
      assert.equal(stalePut.status, 200);
      assert.equal(((await stalePut.json()) as { staleIgnored?: boolean }).staleIgnored, true);

      const untaggedPut = await fetch(`${baseUrl}/api/canvases/601/draft`, {
        method: 'PUT',
        headers: jsonHeader(ALICE),
        body: JSON.stringify({ data: JSON.stringify({ legacy: true }), baseVersion: 1 }),
      });
      assert.equal(untaggedPut.status, 409);

      const staleDel = await fetch(`${baseUrl}/api/canvases/601/draft?clientId=tab_r1&clientSeq=1&expectedRevision=1`, {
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

      // 合法 DELETE 并再次模拟重启 → 旧 PUT (seq=2) 仍无法复活已删草稿
      const validDel = await fetch(`${baseUrl}/api/canvases/601/draft?clientId=tab_r1&clientSeq=3&matchOwnOrExpected=1`, {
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
        body: JSON.stringify({ data: newerData, baseVersion: 1, clientId: 'tab_r1', clientSeq: 2, expectedRevision: 2 }),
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

  it('26. 无现存草稿时主保存空删不误伤他页首次写入，仍封堵本页更早在途 PUT，且缺 clientId/clientSeq 传条件参数返回 400', async () => {
    const cid = await createPrivateCanvas(ALICE, 'empty-delete-no-rev-bump');

    // 缺 clientId/clientSeq 时传 expectedRevision 或 matchOwnOrExpected → 400
    const badDel1 = await fetch(`${baseUrl}/api/canvases/${cid}/draft?expectedRevision=0`, {
      method: 'DELETE',
      headers: authHeader(ALICE),
    });
    assert.equal(badDel1.status, 400);
    const badDel2 = await fetch(`${baseUrl}/api/canvases/${cid}/draft?matchOwnOrExpected=1`, {
      method: 'DELETE',
      headers: authHeader(ALICE),
    });
    assert.equal(badDel2.status, 400);

    // 标签页 A 在无草稿时主保存发 DELETE (tab_a, seq=2) → revision 保持 0，但 tab_a 栅栏推进至 2
    const delEmpty = await fetch(
      `${baseUrl}/api/canvases/${cid}/draft?clientId=tab_a&clientSeq=2&matchOwnOrExpected=1`,
      { method: 'DELETE', headers: authHeader(ALICE) },
    );
    assert.equal(delEmpty.status, 200);
    assert.equal(((await delEmpty.json()) as { revision: number }).revision, 0);

    // 标签页 A 更早发出的在途 PUT (tab_a, seq=1) 晚到 → 被 tab_a 栅栏拦截
    const lateA = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: JSON.stringify({ stale: 'A' }), baseVersion: 1, clientId: 'tab_a', clientSeq: 1, expectedRevision: 0 }),
    });
    assert.equal(lateA.status, 200);
    assert.equal(((await lateA.json()) as { staleIgnored?: boolean }).staleIgnored, true);

    // 标签页 B（已知 revision=0）的首次合法编辑 PUT → 照常成功，不被 A 的空删误伤
    const validB = await fetch(`${baseUrl}/api/canvases/${cid}/draft`, {
      method: 'PUT',
      headers: jsonHeader(ALICE),
      body: JSON.stringify({ data: JSON.stringify({ fresh: 'B' }), baseVersion: 1, clientId: 'tab_b', clientSeq: 1, expectedRevision: 0 }),
    });
    assert.equal(validB.status, 200);
    const bodyB = (await validB.json()) as { revision: number; staleIgnored?: boolean };
    assert.equal(bodyB.staleIgnored, undefined);
    assert.equal(bodyB.revision, 1);
  });
});
