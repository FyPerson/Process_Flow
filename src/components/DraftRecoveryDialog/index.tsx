// 草稿恢复弹窗（阶段 4 P4E；P4 统一 Portal 挂 document.body + 亮洁令牌 + 模态焦点管理）
//
// 用户三选一：恢复 / 稍后再说 / 放弃草稿（保留不隐式 Escape 关闭策略）

import { useRef } from 'react';
import { createPortal } from 'react-dom';
import { useModalFocusTrap } from '../ui';
import './styles.css';

export interface DraftRecoveryInfo {
  baseVersion: number;
  currentVersion: number;
  savedAt: number;
  source: 'server' | 'legacy_local_storage';
  /** 十二审 Claude R3：服务端草稿内容损坏/结构不兼容时提供明确放弃清理出口，避免自动保存永久停摆 */
  corrupt?: boolean;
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
  const isCorrupt = Boolean(info.corrupt);
  const isOutdated = !isCorrupt && info.source === 'server' && info.baseVersion < info.currentVersion;
  const isLegacy = info.source === 'legacy_local_storage';
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const keepBtnRef = useRef<HTMLButtonElement | null>(null);

  // R1：默认聚焦安全的「稍后再说」按钮，限制 Tab 循环，关闭恢复原焦点；不绑定 Escape 保留显式三选一
  useModalFocusTrap({
    active: true,
    containerRef: dialogRef,
    initialFocusRef: keepBtnRef,
  });

  if (typeof document === 'undefined') return null;

  return createPortal(
    <div className="draft-recovery-overlay" role="presentation">
      <div
        ref={dialogRef}
        className="draft-recovery-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="draft-recovery-title"
      >
        <h3 id="draft-recovery-title" className="draft-recovery-title">
          {isCorrupt
            ? '检测到无法解析的草稿'
            : isLegacy
              ? '检测到本地草稿（旧版）'
              : '检测到未保存的草稿'}
        </h3>
        <div className="draft-recovery-body">
          {isCorrupt ? (
            <p className="draft-recovery-warning">
              ⚠️ 服务端存在一份结构损坏或格式不兼容的旧草稿（{formatTime(info.savedAt)}），无法恢复，且会暂停当前画布的草稿自动保存。建议点击「放弃草稿」清理后继续编辑。
            </p>
          ) : isLegacy ? (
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
          {!isCorrupt && (
            <button
              type="button"
              className="draft-recovery-btn draft-recovery-btn--primary"
              onClick={onRestore}
            >
              恢复草稿
            </button>
          )}
          <button
            ref={keepBtnRef}
            type="button"
            className="draft-recovery-btn"
            onClick={onKeep}
          >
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
