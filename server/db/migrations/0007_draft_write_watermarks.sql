-- 0007_draft_write_watermarks：草稿跨重载/乱序/DELETE 防复活写代次水位持久化表
--
-- 背景（体验止痛包七审 Codex R4）：
-- - 此前写代次高水位仅存于单进程内存 Map，PM2 重启或超限淘汰后会丢失，
--   导致已重启后未刷新的旧端或延迟请求仍可能覆盖/删除已有草稿。
-- - 本表与 drafts 表同属一个 SQLite 事务内原子读写，PM2 重启不丢、无淘汰上限、回滚自动一致。

CREATE TABLE IF NOT EXISTS draft_write_watermarks (
  user_id INTEGER NOT NULL,
  canvas_id INTEGER NOT NULL,
  client_gen INTEGER NOT NULL,
  client_seq INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, canvas_id)
);
