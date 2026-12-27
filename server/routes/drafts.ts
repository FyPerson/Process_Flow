// /api/canvases/:cid/draft 路由（阶段 4 P4B，方案 §4.6 + 体验止痛包十一审严格 CAS 协议）
//
// 鉴权：requireAuth（游客无草稿语义）
// 权限：canRead（看不到的画布也不该能存草稿）
// 三个端点：
//   GET    /api/canvases/:cid/draft  → 取当前用户对该画布的草稿（附 revision）；404 亦附当前 revision
//   PUT    /api/canvases/:cid/draft  → 上传/覆盖草稿（带写戳时强制要求 clientId+clientSeq+expectedRevision）；413 / 429 / 409 / 400
//   DELETE /api/canvases/:cid/draft  → 幂等条件删除（带写戳时强制要求 expectedRevision 或 matchOwnOrExpected=1，可选 minBaseVersion）

import { Router, type Request, type Response } from 'express';
import { requireAuth } from '../middleware/auth.ts';
import { validateBody } from '../middleware/validate.ts';
import { PutDraftRequestSchema } from '../schemas/draft.ts';
import { canRead, getCanvasRow, type CanvasRow } from '../services/canvases.ts';
import { deleteDraft, getDraft, getDraftRevision, putDraft } from '../services/drafts.ts';

export const draftsRouter: Router = Router();

function parseCanvasId(req: Request, res: Response): number | null {
  const cid = Number(req.params.cid);
  if (!Number.isInteger(cid) || cid <= 0) {
    res.status(400).json({ error: 'invalid_id' });
    return null;
  }
  return cid;
}

function getReadableCanvas(cid: number, req: Request, res: Response): CanvasRow | null {
  const row = getCanvasRow(cid);
  if (!row) {
    res.status(404).json({ error: 'not_found' });
    return null;
  }
  if (!canRead(row, req.user ?? null)) {
    res.status(403).json({ error: 'forbidden' });
    return null;
  }
  return row;
}

// =====================================================================
// GET /api/canvases/:cid/draft
// =====================================================================
draftsRouter.get(
  '/api/canvases/:cid/draft',
  requireAuth,
  (req: Request, res: Response) => {
    const cid = parseCanvasId(req, res);
    if (cid === null) return;
    if (!getReadableCanvas(cid, req, res)) return;

    const user = req.user!;
    const draft = getDraft({ userId: user.id, canvasId: cid });
    if (!draft) {
      const revision = getDraftRevision({ userId: user.id, canvasId: cid });
      res.status(404).json({ error: 'no_draft', revision });
      return;
    }
    res.json({
      draft: {
        canvasId: draft.canvas_id,
        data: draft.data, // JSON 字符串原样返回；客户端 JSON.parse
        baseVersion: draft.base_version,
        savedAt: draft.saved_at,
        revision: draft.revision,
      },
    });
  },
);

// =====================================================================
// PUT /api/canvases/:cid/draft
// =====================================================================
draftsRouter.put(
  '/api/canvases/:cid/draft',
  requireAuth,
  validateBody(PutDraftRequestSchema),
  (req: Request, res: Response) => {
    const cid = parseCanvasId(req, res);
    if (cid === null) return;
    if (!getReadableCanvas(cid, req, res)) return;

    const user = req.user!;
    const body = req.body as import('../schemas/draft.ts').PutDraftRequest;

    // 校验顺序：
    // 1. 字节数（防 JSON.parse 大字符串 OOM 风险）→ 413 draft_too_large
    // 2. JSON 合法性（codex P4 二审 #8）→ 400 draft_corrupted
    // 3. 单客户端栅栏 + 主版本下界 + 严格修订号 CAS + 配额检查 + upsert（service 层单事务）
    const dataBytes = Buffer.byteLength(body.data, 'utf-8');
    if (dataBytes > 2 * 1024 * 1024) {
      res.status(413).json({
        error: 'draft_too_large',
        message: `draft data exceeds 2MB limit (got ${dataBytes} bytes)`,
      });
      return;
    }
    try {
      JSON.parse(body.data);
    } catch {
      res.status(400).json({
        error: 'draft_corrupted',
        message: 'draft.data is not valid JSON',
      });
      return;
    }

    const result = putDraft({
      userId: user.id,
      canvasId: cid,
      data: body.data,
      baseVersion: body.baseVersion,
      clientId: body.clientId,
      clientSeq: body.clientSeq,
      expectedRevision: body.expectedRevision,
    });

    if (!result.ok) {
      res.status(result.status!).json({
        error: result.error,
        message: result.message,
        ...(result.currentRevision !== undefined ? { currentRevision: result.currentRevision } : {}),
      });
      return;
    }
    res.json({
      ok: true,
      savedAt: result.savedAt,
      ...(result.staleIgnored
        ? { staleIgnored: true, currentRevision: result.currentRevision }
        : { revision: result.revision }),
    });
  },
);

// =====================================================================
// DELETE /api/canvases/:cid/draft（幂等；带写戳时强制要求条件模式）
// =====================================================================
draftsRouter.delete(
  '/api/canvases/:cid/draft',
  requireAuth,
  (req: Request, res: Response) => {
    const cid = parseCanvasId(req, res);
    if (cid === null) return;
    const canvasRow = getReadableCanvas(cid, req, res);
    if (!canvasRow) return;

    const rawClientId = req.query.clientId;
    const rawSeq = req.query.clientSeq;
    const rawExpectedRev = req.query.expectedRevision;
    const rawMinBaseVersion = req.query.minBaseVersion;
    let clientId: string | undefined;
    let clientSeq: number | undefined;
    let expectedRevision: number | undefined;
    let minBaseVersion: number | undefined;

    if (rawClientId !== undefined || rawSeq !== undefined) {
      if (
        typeof rawClientId !== 'string' ||
        rawClientId.length === 0 ||
        rawClientId.length > 64
      ) {
        res.status(400).json({ error: 'invalid_input', message: 'invalid clientId' });
        return;
      }
      const parsedSeq = Number(rawSeq);
      if (!Number.isSafeInteger(parsedSeq) || parsedSeq <= 0) {
        res.status(400).json({ error: 'invalid_input', message: 'invalid clientSeq' });
        return;
      }
      clientId = rawClientId;
      clientSeq = parsedSeq;
    }

    if (rawExpectedRev !== undefined) {
      const parsedRev = Number(rawExpectedRev);
      if (!Number.isSafeInteger(parsedRev) || parsedRev < 0) {
        res.status(400).json({ error: 'invalid_input', message: 'invalid expectedRevision' });
        return;
      }
      expectedRevision = parsedRev;
    }

    if (rawMinBaseVersion !== undefined) {
      const parsedMinVer = Number(rawMinBaseVersion);
      if (!Number.isSafeInteger(parsedMinVer) || parsedMinVer <= 0 || parsedMinVer > canvasRow.version) {
        res.status(400).json({ error: 'invalid_input', message: 'invalid minBaseVersion' });
        return;
      }
      minBaseVersion = parsedMinVer;
    }

    const matchOwnOrExpected =
      req.query.matchOwnOrExpected === '1' || req.query.matchOwnOrExpected === 'true';

    if ((expectedRevision !== undefined || matchOwnOrExpected || minBaseVersion !== undefined) && clientId === undefined) {
      res.status(400).json({
        error: 'invalid_input',
        message: 'conditional DELETE options require clientId and clientSeq',
      });
      return;
    }
    if (clientId !== undefined && expectedRevision === undefined && !matchOwnOrExpected) {
      res.status(400).json({
        error: 'invalid_input',
        message: 'tagged DELETE requires expectedRevision or matchOwnOrExpected=1',
      });
      return;
    }

    const user = req.user!;
    const result = deleteDraft({
      userId: user.id,
      canvasId: cid,
      clientId,
      clientSeq,
      expectedRevision,
      matchOwnOrExpected,
      minBaseVersion,
    });
    if (!result.ok) {
      res.status(result.status!).json({
        error: result.error,
        message: result.message,
        ...(result.currentRevision !== undefined ? { currentRevision: result.currentRevision } : {}),
      });
      return;
    }
    res.json({
      ok: true,
      ...(result.staleIgnored
        ? { staleIgnored: true, currentRevision: result.currentRevision }
        : { revision: result.revision }),
    });
  },
);
