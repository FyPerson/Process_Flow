import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { CanvasSheet } from '../../types/flow';
import {
  generateStructuredFlowFromText,
  STRUCTURED_FLOW_EXAMPLE_JSON,
} from '../../utils/structuredFlowGenerator';
import { useModalFocusTrap } from '../ui';

interface StructuredFlowModalProps {
  open: boolean;
  readOnly: boolean;
  currentSheetCount: number;
  maxSheetCount?: number;
  onClose: () => void;
  onConfirmAppendSheet: (sheet: CanvasSheet) => { ok: boolean; error?: string };
}

export function StructuredFlowModal({
  open,
  readOnly,
  currentSheetCount,
  maxSheetCount = 20,
  onClose,
  onConfirmAppendSheet,
}: StructuredFlowModalProps) {
  const [rawText, setRawText] = useState(STRUCTURED_FLOW_EXAMPLE_JSON);
  // S5 R6：输入文本 150ms 防抖后再运行同步布局/降交叉预览，避免大 JSON 键入卡顿
  const [debouncedRawText, setDebouncedRawText] = useState(STRUCTURED_FLOW_EXAMPLE_JSON);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) return;
    if (rawText === debouncedRawText) return;
    const timer = window.setTimeout(() => {
      setDebouncedRawText(rawText);
    }, 150);
    return () => window.clearTimeout(timer);
  }, [open, rawText, debouncedRawText]);

  const handleClose = useCallback(() => {
    setSubmitError(null);
    onClose();
  }, [onClose]);

  useModalFocusTrap({
    active: open,
    containerRef: dialogRef,
    initialFocusRef: closeBtnRef,
    onEscape: handleClose,
  });

  const preview = useMemo(() => {
    if (!open) return null;
    try {
      return { ok: true as const, data: generateStructuredFlowFromText(debouncedRawText) };
    } catch (err) {
      return {
        ok: false as const,
        error: err instanceof Error ? err.message : '结构化流程解析失败',
      };
    }
  }, [open, debouncedRawText]);

  if (!open) return null;

  const isPreviewPending = rawText !== debouncedRawText;
  const limitReached = currentSheetCount >= maxSheetCount;
  const canConfirm = !readOnly && !limitReached && !isPreviewPending && preview?.ok === true;

  const handleConfirm = () => {
    if (readOnly) {
      setSubmitError('当前画布为只读状态，无法追加新页签');
      return;
    }
    if (currentSheetCount >= maxSheetCount) {
      setSubmitError(`单个项目最多包含 ${maxSheetCount} 个页签，请先清理后再生成`);
      return;
    }
    if (!preview || !preview.ok) {
      setSubmitError(preview?.error || '请先修正输入 JSON 错误');
      return;
    }
    const res = onConfirmAppendSheet(preview.data.sheet);
    if (!res.ok) {
      setSubmitError(res.error || '追加页签失败，请刷新后重试');
      return;
    }
    handleClose();
  };

  return createPortal(
    <div className="enhance-modal-backdrop" role="presentation" onClick={handleClose}>
      <div
        ref={dialogRef}
        className="enhance-modal enhance-modal--wide"
        role="dialog"
        aria-modal="true"
        aria-labelledby="structured-flow-modal-title"
        onClick={(e) => e.stopPropagation()}
        data-testid="structured-flow-modal"
      >
        <div className="enhance-modal__header">
          <div>
            <h3 id="structured-flow-modal-title" className="enhance-modal__title">
              结构化流程一键生成
            </h3>
            <p className="enhance-modal__subtitle">
              粘贴简明泳道/节点/连线 JSON，自动排布竖向泳道并尝试消除交叉，追加为新页签（不覆盖已有页签）。
            </p>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="enhance-modal__close"
            onClick={handleClose}
            aria-label="关闭结构化流程生成窗口"
          >
            ✕
          </button>
        </div>

        <div className="enhance-modal__body">
          <div className="enhance-toolbar-row">
            <span className="enhance-hint">
              上限：≤ 12 泳道、≤ 200 节点、≤ 600 连线、≤ 2MB（当前项目 {currentSheetCount}/{maxSheetCount} 页签）
            </span>
            <button
              type="button"
              className="enhance-btn-ghost"
              onClick={() => {
                setRawText(STRUCTURED_FLOW_EXAMPLE_JSON);
                setDebouncedRawText(STRUCTURED_FLOW_EXAMPLE_JSON);
                setSubmitError(null);
              }}
            >
              恢复示例模板
            </button>
          </div>

          <textarea
            className="enhance-code-textarea"
            value={rawText}
            onChange={(e) => {
              setRawText(e.target.value);
              setSubmitError(null);
            }}
            rows={14}
            spellCheck={false}
            aria-label="结构化流程 JSON 输入"
            data-testid="structured-flow-textarea"
          />

          {preview && preview.ok ? (
            <div className="enhance-status-box is-ok" role="status" data-testid="structured-flow-preview">
              <span>
                校验通过：<strong>{preview.data.sheet.name}</strong> · {preview.data.laneCount} 条泳道 ·{' '}
                {preview.data.nodeCount} 个节点 · {preview.data.edgeCount} 条连线 · 检测到{' '}
                <strong>{preview.data.crossingPairCount} 处交叉边对</strong>
                {preview.data.optimizedTimedOut ? '（已达优化时间预算，保留当前最佳结果）' : ''}
              </span>
            </div>
          ) : (
            <div className="enhance-status-box is-error" role="alert" data-testid="structured-flow-error">
              {preview?.error || '请输入合法的结构化 JSON'}
            </div>
          )}

          {limitReached && (
            <div className="enhance-status-box is-error" role="alert">
              当前项目已达 {maxSheetCount} 个页签上限，无法继续追加。
            </div>
          )}

          {submitError && (
            <div className="enhance-status-box is-error" role="alert">
              {submitError}
            </div>
          )}
        </div>

        <div className="enhance-modal__footer">
          <button type="button" className="enhance-btn-secondary" onClick={handleClose}>
            取消
          </button>
          <button
            type="button"
            className="enhance-btn-primary"
            disabled={!canConfirm}
            onClick={handleConfirm}
            data-testid="structured-flow-confirm"
          >
            生成并追加为新页签
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
