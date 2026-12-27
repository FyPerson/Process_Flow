// Zod schemas for /api/canvases/:cid/draft（阶段 4 P4B）
//
// data 字段为 JSON 字符串（客户端先 JSON.stringify 整个 FlowDefinition / MultiCanvasProject）
// 服务端不再校验 data 内部 schema（避免双倍 zod 成本，且 PUT canvases 时会再校验）。
//
// 大小限制走两层：
// 1. express.json({ limit: '2mb' }) 全局拦截过大 body
// 2. service 层 putDraft 再查 Buffer.byteLength 兜底（防绕过）

import { z } from 'zod';

export const PutDraftRequestSchema = z
  .object({
    data: z.string().min(1), // JSON 字符串，至少 1 字节
    baseVersion: z.number().int().nonnegative(),
    // 四审 Codex R1：可选客户端会话标识与单调写序号（向后兼容旧调用方），
    // 防止同画布并发 tick/unload 请求乱序到达服务端时旧写入覆盖新写入
    clientSessionId: z.string().min(1).max(64).optional(),
    clientSeq: z.number().int().positive().optional(),
  })
  .strict()
  .refine(
    (v) => (v.clientSessionId === undefined) === (v.clientSeq === undefined),
    { message: 'clientSessionId and clientSeq must be provided together' },
  );

export type PutDraftRequest = z.infer<typeof PutDraftRequestSchema>;
