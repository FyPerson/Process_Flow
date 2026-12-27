// 草稿 PUT 请求体 schema（阶段 4 P4B + 体验止痛包十一审严格 CAS 协议）

import { z } from 'zod';

/**
 * PUT /api/canvases/:cid/draft
 * - data: JSON 字符串（原始 string；业务结构由前端序列化，服务端只验合法 JSON 与 2MB 字节上限）
 * - baseVersion: 必填正整数，表示草稿基于哪个主版本
 * - clientId / clientSeq / expectedRevision: 新客户端三元 CAS 写戳（三者必须同时提供，不可省略 expectedRevision）
 */
export const PutDraftRequestSchema = z
  .object({
    data: z.string().min(2, 'draft data cannot be empty'),
    baseVersion: z.number().int().positive('baseVersion must be a positive integer'),
    clientId: z.string().min(1).max(64).optional(),
    clientSeq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    expectedRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
  })
  .strict()
  .refine(
    (val) => {
      const hasClientId = val.clientId !== undefined;
      const hasClientSeq = val.clientSeq !== undefined;
      const hasExpectedRev = val.expectedRevision !== undefined;
      return (hasClientId && hasClientSeq && hasExpectedRev) || (!hasClientId && !hasClientSeq && !hasExpectedRev);
    },
    { message: 'clientId, clientSeq, and expectedRevision must all be provided together' },
  );

export type PutDraftRequest = z.infer<typeof PutDraftRequestSchema>;
