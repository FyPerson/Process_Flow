-- 阶段 4 体验止痛包：草稿服务端权威修订号 CAS 表 + 单客户端写序号栅栏表
-- 与 drafts 表在同一 SQLite 事务中原子更新，确保跨 PM2 重启、多标签页、主保存与弹窗放弃均具备强一致性：
-- 1. draft_revisions：记录每 (user_id, canvas_id) 的权威修订号、当前归属 client_id、同端连续归属起点、
--    该用户已提交主版本下界 min_base_version 与新协议接入标记 has_tagged_client；
-- 2. draft_client_fences：记录每 (user_id, canvas_id, client_id) 已处理的最高写序号 max_seq，
--    即便条件 DELETE 跳过他页草稿，也无条件推进本客户端栅栏，永久拦截本页更早的在途 PUT。

CREATE TABLE IF NOT EXISTS draft_revisions (
  user_id INTEGER NOT NULL,
  canvas_id INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  owner_client_id TEXT,
  owner_start_revision INTEGER NOT NULL DEFAULT 0,
  min_base_version INTEGER NOT NULL DEFAULT 0,
  has_tagged_client INTEGER NOT NULL DEFAULT 0,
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

-- 为升级前已存在的存量草稿补建初始修订记录（revision=1, 无主归属, 锁定旧无戳客户端 409）
INSERT OR IGNORE INTO draft_revisions (
  user_id, canvas_id, revision, owner_client_id, owner_start_revision, min_base_version, has_tagged_client, updated_at
)
SELECT user_id, canvas_id, 1, NULL, 1, 0, 1, saved_at FROM drafts;
