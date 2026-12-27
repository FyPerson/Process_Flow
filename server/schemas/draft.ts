// Zod schemas for /api/canvases/:cid/draft（阶段 4 P4B + 体验止痛包十审 CAS 协议）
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
    // 十审收口：可选成对客户端唯一实例标识与单调写序号 + 可选服务端权威修订号 CAS（向后兼容旧调用方）
    clientId: z.string().min(1).max(64).optional(),
    clientSeq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    expectedRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  })
  .strict()
  .refine(
    (v) => (v.clientId === undefined) === (v.clientSeq === undefined),
    { message: 'clientId and clientSeq must be provided together' },
  )
  .refine(
    (v) => v.expectedRevision === undefined || v.clientId !== undefined,
    { message: 'expectedRevision requires clientId and clientSeq' },
  );

export type PutDraftRequest = z.infer<typeof PutDraftRequestSchema>;
