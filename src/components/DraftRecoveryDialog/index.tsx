// 草稿恢复弹窗（阶段 4 P4E；P4 统一 Portal 挂 document.body + 亮洁令牌样式）
//
// 触发场景：
// 1. 打开服务端画布 → GET /api/canvases/:cid/draft 命中（baseVersion 与 currentVersion 比较）
// 2. 一次性 localStorage 迁移检测命中（旧 'saved-flow-data'）
//
// 用户三选一：恢复 / 稍后再说 / 放弃草稿

import { createPortal } from 'react-dom';
import './styles.css';

export interface DraftRecoveryInfo {
  baseVersion: number;
  currentVersion: number;
  savedAt: number;
  source: 'server' | 'legacy_local_storage';
}

interface Props {
  info: DraftRecoveryInfo;
  onRestore: () => void;
  onDiscard: () => void;
  onKeep: () => void;
}

function formatTime(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function DraftRecoveryDialog({ info, onRestore, onDiscard, onKeep }: Props) {
  const isOutdated = info.source === 'server' && info.baseVersion < info.currentVersion;
  const isLegacy = info.source === 'legacy_local_storage';

  if (typeof document === 'undefined') return null;

  return createPortal(
    <div className="draft-recovery-overlay" role="presentation">
      <div
        className="draft-recovery-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="draft-recovery-title"
      >
        <h3 id="draft-recovery-title" className="draft-recovery-title">
          {isLegacy ? '检测到本地草稿（旧版）' : '检测到未保存的草稿'}
        </h3>
        <div className="draft-recovery-body">
          {isLegacy ? (
            <p>
              在你的浏览器本地缓存里发现了之前的草稿。当前版本已经使用服务端保存，旧的本地草稿可能不再需要。
            </p>
          ) : (
            <p>
              你上次离开此画布时有一份未保存到主版本的草稿（{formatTime(info.savedAt)}）。
            </p>
          )}
          {isOutdated && (
            <p className="draft-recovery-warning">
              ⚠️ 此草稿基于版本 v{info.baseVersion}，但主版本已被他人更新到 v
              {info.currentVersion}。如果恢复后保存，服务端会拒绝（要求基于最新版本）。
              建议先导出草稿备份再决定。
            </p>
          )}
        </div>
        <div className="draft-recovery-actions">
          <button
            type="button"
            className="draft-recovery-btn draft-recovery-btn--primary"
            onClick={onRestore}
          >
            恢复草稿
          </button>
          <button type="button" className="draft-recovery-btn" onClick={onKeep}>
            稍后再说
          </button>
          <button
            type="button"
            className="draft-recovery-btn draft-recovery-btn--danger"
            onClick={onDiscard}
          >
            放弃草稿
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
