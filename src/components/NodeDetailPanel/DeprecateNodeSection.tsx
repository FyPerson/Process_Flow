// P3C 标废弃 UI 区块（NodeDetailPanel 单一入口，codex 取舍 1 推荐 A）
//
// 不变量（与服务端 P3A 对齐）：
// - 标废弃是单向操作（false → true），服务端不支持取消废弃
// - 任何登录用户可触发（公开权限），不需 creator 校验
// - 二次确认必填（codex 取舍 3：不做 toast undo，因为服务端不支持撤销）
// - 已废弃节点 → 按钮 disabled，文案告知用户"恢复需 admin 介入或导入旧版本"
// - P3：确认弹窗经 createPortal(..., document.body) 挂根级（z-index: --z-modal-critical 4000），
//   脱离 .detail-panel 的 backdrop-filter 层叠上下文，并补全 useBackdropClickClose 与 Escape 关闭

import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Node } from '@xyflow/react';
import type { FlowNodeData, NodeUpdateParams } from '../../types/flow';
import { formatDeprecatedAt, formatDeprecatedTooltip } from '../../utils/formatDeprecated';
import { useBackdropClickClose } from '../useBackdropClickClose';
import { Card } from '../ui';

interface DeprecateNodeSectionProps {
  /** 当前节点数据（包含 is_deprecated / deprecated_by_username / deprecated_at） */
  nodeData: FlowNodeData;
  /** 用于计算受影响的连线数（二次确认 dialog 显示影响范围） */
  allNodes: Node<FlowNodeData>[];
  /** 当前画布所有连线（计算影响范围用） */
  edgeCount: { fromOrTo: number };
  /** 触发标废弃（写 data.is_deprecated=true，由 onNodeChange → autosave 推到服务端） */
  onNodeChange: (id: string, updates: NodeUpdateParams) => void;
  /** 只读模式（游客 / 归档画布）→ 隐藏整个区块 */
  readOnly: boolean;
}

export function DeprecateNodeSection({
  nodeData,
  edgeCount,
  onNodeChange,
  readOnly,
}: DeprecateNodeSectionProps) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const isDeprecated = !!nodeData.is_deprecated;

  const deprecatedAtText = useMemo(
    () => formatDeprecatedAt(nodeData.deprecated_at),
    [nodeData.deprecated_at],
  );
  const deprecatedByText =
    nodeData.deprecated_by_username ||
    (nodeData.deprecated_by ? `用户 #${nodeData.deprecated_by}` : '');

  if (readOnly) return null;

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
          type="button"
          className="panel-danger-btn"
          onClick={() => setConfirmOpen(true)}
        >
          标记为已废弃
        </button>
      )}

      {confirmOpen && (
        <DeprecateConfirmDialog
          nodeName={nodeData.name}
          edgeCount={edgeCount.fromOrTo}
          onCancel={() => setConfirmOpen(false)}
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

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        e.stopPropagation();
        onCancel();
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
          <button type="button" className="deprecate-modal-btn" onClick={onCancel}>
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
