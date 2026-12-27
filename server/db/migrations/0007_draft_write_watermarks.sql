-- 0007_draft_write_watermarks：草稿服务端权威修订号（CAS）与单客户端防乱序/防复活栅栏
--
-- 背景（体验止痛包十审收口）：
-- 1. draft_revisions：每个 (user_id, canvas_id) 的服务端单调修订号与当前草稿归属 client_id，
--    彻底摆脱客户端时钟与 localStorage 竞争，实现跨重载、多标签页、存量无主草稿、恢复后再保存、
--    以及恢复弹窗显式放弃的严格 CAS 校验。
-- 2. draft_client_fences：每个 (user_id, canvas_id, client_id) 的最大已见 client_seq，
--    与当前草稿归属解耦：即便某页条件删除跳过了他页草稿，本页旧序号 PUT 仍被永久拦截，绝不复活或覆写。
-- 两表均与 drafts 表在同一 SQLite 事务内原子提交/回滚，PM2 重启不丢。

CREATE TABLE IF NOT EXISTS draft_revisions (
  user_id INTEGER NOT NULL,
  canvas_id INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  owner_client_id TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, canvas_id)
);

CREATE TABLE IF NOT EXISTS draft_client_fences (
  user_id INTEGER NOT NULL,
  canvas_id INTEGER NOT NULL,
  client_id TEXT NOT NULL,
  max_seq INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, canvas_id, client_id)
);
