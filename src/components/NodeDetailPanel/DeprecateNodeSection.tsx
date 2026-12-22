// P3C 标废弃 UI 区块（NodeDetailPanel 单一入口，codex 取舍 1 推荐 A）
//
// 不变量（与服务端 P3A 对齐）：
// - 标废弃是单向操作（false → true），服务端不支持取消废弃
// - 任何登录用户可触发（公开权限），不需 creator 校验
// - 二次确认必填（codex 取舍 3：不做 toast undo，因为服务端不支持撤销）
// - 已废弃节点 → 按钮 disabled，文案告知用户"恢复需 admin 介入或导入旧版本"
// - P3 + 外审 R2：确认弹窗经 createPortal(..., document.body) 挂根级（z-index: 4000），
//   打开时聚焦「取消」按钮、限制 Tab 循环、关闭后恢复原焦点，且切节点时重置 confirmOpen

import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Node } from '@xyflow/react';
import type { FlowNodeData, NodeUpdateParams } from '../../types/flow';
import { formatDeprecatedAt, formatDeprecatedTooltip } from '../../utils/formatDeprecated';
import { useBackdropClickClose } from '../useBackdropClickClose';
import { Card } from '../ui';

interface DeprecateNodeSectionProps {
  nodeData: FlowNodeData;
  allNodes: Node<FlowNodeData>[];
  edgeCount: { fromOrTo: number };
  onNodeChange: (id: string, updates: NodeUpdateParams) => void;
  readOnly: boolean;
}

export function DeprecateNodeSection({
  nodeData,
  edgeCount,
  onNodeChange,
  readOnly,
}: DeprecateNodeSectionProps) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const triggerBtnRef = useRef<HTMLButtonElement | null>(null);
  const isDeprecated = !!nodeData.is_deprecated;

  // 切换选中节点时重置确认弹窗，避免把前一个节点的确认态带到新节点
  useEffect(() => {
    setConfirmOpen(false);
  }, [nodeData.id]);

  const deprecatedAtText = useMemo(
    () => formatDeprecatedAt(nodeData.deprecated_at),
    [nodeData.deprecated_at],
  );
  const deprecatedByText =
    nodeData.deprecated_by_username ||
    (nodeData.deprecated_by ? `用户 #${nodeData.deprecated_by}` : '');

  if (readOnly) return null;

  const displayTargetName =
    nodeData.name || (nodeData as FlowNodeData & { label?: string }).label || nodeData.id;

  const handleCloseConfirm = () => {
    setConfirmOpen(false);
    requestAnimationFrame(() => {
      triggerBtnRef.current?.focus();
    });
  };

  const handleConfirmDeprecate = () => {
    onNodeChange(nodeData.id, {
      data: { is_deprecated: true } as Partial<FlowNodeData>,
    });
    setConfirmOpen(false);
  };

  return (
    <Card title="废弃管理">
      {isDeprecated ? (
        <div>
          <div
            className="deprecate-status-box"
            title={formatDeprecatedTooltip({
              deprecated_by: nodeData.deprecated_by,
              deprecated_at: nodeData.deprecated_at,
              deprecated_by_username: nodeData.deprecated_by_username,
            })}
          >
            <div className="deprecate-status-title">● 节点已废弃</div>
            {deprecatedByText && (
              <div>
                {deprecatedByText}
                {deprecatedAtText && ` · ${deprecatedAtText}`}
              </div>
            )}
          </div>
          <div className="deprecate-note">
            标废弃为单向操作，前端不支持取消。如需恢复请联系管理员或导入历史版本。
          </div>
        </div>
      ) : (
        <button
          ref={triggerBtnRef}
          type="button"
          className="panel-danger-btn"
          onClick={() => setConfirmOpen(true)}
        >
          标记为已废弃
        </button>
      )}

      {confirmOpen && (
        <DeprecateConfirmDialog
          nodeName={displayTargetName}
          edgeCount={edgeCount.fromOrTo}
          onCancel={handleCloseConfirm}
          onConfirm={handleConfirmDeprecate}
        />
      )}
    </Card>
  );
}

interface DeprecateConfirmDialogProps {
  nodeName: string;
  edgeCount: number;
  onCancel: () => void;
  onConfirm: () => void;
}

function DeprecateConfirmDialog({
  nodeName,
  edgeCount,
  onCancel,
  onConfirm,
}: DeprecateConfirmDialogProps) {
  const backdropHandlers = useBackdropClickClose(onCancel);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    // R2：打开不可逆操作确认弹窗时默认聚焦「取消」，并在弹窗内约束 Tab 循环
    cancelBtnRef.current?.focus();

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.stopPropagation();
        onCancel();
        return;
      }
      if (e.key === 'Tab' && dialogRef.current) {
        const focusables = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>(
            'button:not(:disabled), [href], input:not(:disabled), [tabindex]:not([tabindex="-1"])',
          ),
        );
        if (focusables.length === 0) return;
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;
        if (e.shiftKey) {
          if (active === first || !dialogRef.current.contains(active)) {
            e.preventDefault();
            last.focus();
          }
        } else if (active === last || !dialogRef.current.contains(active)) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onCancel]);

  if (typeof document === 'undefined') return null;

  return createPortal(
    <div
      className="deprecate-modal-backdrop"
      onMouseDown={backdropHandlers.onMouseDown}
      onMouseUp={backdropHandlers.onMouseUp}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="deprecate-modal-title"
        className="deprecate-modal-card"
        onClick={(e) => e.stopPropagation()}
      >
        <div id="deprecate-modal-title" className="deprecate-modal-title">
          确认标记废弃？
        </div>
        <div className="deprecate-modal-body">
          将把节点 <strong>{nodeName}</strong> 标记为已废弃。
          {edgeCount > 0 && (
            <div>
              受影响：弱化 <strong>{edgeCount}</strong> 条相关连线（半透明显示）。
            </div>
          )}
          <div className="deprecate-modal-warn">
            此操作单向不可逆，前端无法撤销。如需恢复需联系管理员或导入历史版本。
          </div>
        </div>
        <div className="deprecate-modal-actions">
          <button
            ref={cancelBtnRef}
            type="button"
            className="deprecate-modal-btn"
            onClick={onCancel}
          >
            取消
          </button>
          <button
            type="button"
            className="deprecate-modal-btn deprecate-modal-btn--danger"
            onClick={onConfirm}
          >
            标记废弃
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
