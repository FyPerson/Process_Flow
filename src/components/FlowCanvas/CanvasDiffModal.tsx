import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Node } from '@xyflow/react';
import type { FlowNodeData } from '../../types/flow';
import {
  diffSheetNodes,
  matchBaselineSheet,
  MAX_DIFF_BASELINE_BYTES,
  parseBaselineProjectJson,
  type BaselineProject,
  type SheetDiffResult,
} from '../../utils/canvasDiff';
import { useModalFocusTrap } from '../ui';

interface CanvasDiffModalProps {
  open: boolean;
  currentSheetId?: string;
  currentSheetName?: string;
  currentNodes: readonly Node<FlowNodeData>[];
  activeDiff: SheetDiffResult | null;
  onClose: () => void;
  onApplyDiff: (baseline: BaselineProject, sheetId: string) => void;
  onClearDiff: () => void;
}

export function CanvasDiffModal({
  open,
  currentSheetId,
  currentSheetName,
  currentNodes,
  activeDiff,
  onClose,
  onApplyDiff,
  onClearDiff,
}: CanvasDiffModalProps) {
  const [baseline, setBaseline] = useState<BaselineProject | null>(null);
  const [selectedSheetId, setSelectedSheetId] = useState<string>('');
  const [pasteText, setPasteText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  // S0 R7 + S5 R3：异步读取绑定操作序号与最新生命周期 ref，避免过期闭包或覆盖后续输入
  const opSeqRef = useRef(0);
  const latestRef = useRef({ open, currentSheetId });

  useModalFocusTrap({
    active: open,
    containerRef: dialogRef,
    initialFocusRef: closeBtnRef,
    onEscape: onClose,
  });

  // 切页签或开关弹窗时推进 opSeq 并同步最新状态 ref，废止仍在途的文件读取
  useEffect(() => {
    latestRef.current = { open, currentSheetId };
    opSeqRef.current += 1;
  }, [open, currentSheetId]);

  const applyParsedBaseline = (proj: BaselineProject) => {
    setBaseline(proj);
    const matched = matchBaselineSheet(proj, currentSheetId, currentSheetName);
    setSelectedSheetId(matched.id);
    setError(null);
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    // S5 R3：校验大小前先推进序号，确保选择超限文件 B 时立即废止在途的文件 A 读取
    const seq = ++opSeqRef.current;
    const expectedSheetId = currentSheetId;

    if (file.size > MAX_DIFF_BASELINE_BYTES) {
      setBaseline(null);
      setError('基线 JSON 文件超过 2MB 体积上限，无法对比');
      return;
    }

    file
      .text()
      .then((text) => {
        if (
          opSeqRef.current !== seq ||
          !latestRef.current.open ||
          latestRef.current.currentSheetId !== expectedSheetId
        ) {
          return;
        }
        try {
          const parsed = parseBaselineProjectJson(text);
          setPasteText('');
          applyParsedBaseline(parsed);
        } catch (err) {
          setBaseline(null);
          setError(err instanceof Error ? err.message : '基线 JSON 解析失败');
        }
      })
      .catch(() => {
        if (
          opSeqRef.current !== seq ||
          !latestRef.current.open ||
          latestRef.current.currentSheetId !== expectedSheetId
        ) {
          return;
        }
        setError('读取基线文件失败，请重试');
      });
  };

  const handleParsePaste = () => {
    opSeqRef.current += 1;
    try {
      const parsed = parseBaselineProjectJson(pasteText);
      applyParsedBaseline(parsed);
    } catch (err) {
      setBaseline(null);
      setError(err instanceof Error ? err.message : '基线 JSON 解析失败');
    }
  };

  // S5 R4：弹窗关闭时不计算未应用预览，打开时实时派生或回退已应用的统一 activeDiff
  const previewDiff = useMemo<SheetDiffResult | null>(() => {
    if (!open) return null;
    if (!baseline) return activeDiff;
    const sheet = baseline.sheets.find((s) => s.id === selectedSheetId) ?? baseline.sheets[0];
    if (!sheet) return null;
    return diffSheetNodes(baseline.name, sheet, currentNodes);
  }, [open, baseline, selectedSheetId, currentNodes, activeDiff]);

  if (!open) return null;

  return createPortal(
    <div className="enhance-modal-backdrop" role="presentation" onClick={onClose}>
      <div
        ref={dialogRef}
        className="enhance-modal enhance-modal--wide"
        role="dialog"
        aria-modal="true"
        aria-labelledby="canvas-diff-modal-title"
        onClick={(e) => e.stopPropagation()}
        data-testid="canvas-diff-modal"
      >
        <div className="enhance-modal__header">
          <div>
            <h3 id="canvas-diff-modal-title" className="enhance-modal__title">
              画布版本 JSON 对比（只读叠加视图）
            </h3>
            <p className="enhance-modal__subtitle">
              上传或粘贴旧版/基线画布 JSON，以只读方式高亮当前页签的新增与修改节点，不会改动主图或触发自动保存。
            </p>
          </div>
          <button
            ref={closeBtnRef}
            type="button"
            className="enhance-modal__close"
            onClick={onClose}
            aria-label="关闭画布版本对比窗口"
          >
            ✕
          </button>
        </div>

        <div className="enhance-modal__body">
          <div className="enhance-toolbar-row">
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <input
                ref={fileInputRef}
                type="file"
                accept=".json,application/json"
                style={{ display: 'none' }}
                onChange={handleFileChange}
                data-testid="diff-file-input"
              />
              <button
                type="button"
                className="enhance-btn-secondary"
                onClick={() => fileInputRef.current?.click()}
              >
                选择基线 JSON 文件（≤2MB）
              </button>
              {baseline && baseline.sheets.length > 1 && (
                <label className="enhance-inline-select">
                  <span>对比基线页签：</span>
                  <select
                    value={selectedSheetId}
                    onChange={(e) => setSelectedSheetId(e.target.value)}
                    aria-label="选择对比基线页签"
                  >
                    {baseline.sheets.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>
            {activeDiff && (
              <button
                type="button"
                className="enhance-btn-ghost"
                onClick={() => {
                  opSeqRef.current += 1;
                  onClearDiff();
                  setBaseline(null);
                  setPasteText('');
                  setError(null);
                }}
                data-testid="diff-clear-btn"
              >
                退出当前对比
              </button>
            )}
          </div>

          <div className="enhance-paste-row">
            <textarea
              className="enhance-code-textarea"
              rows={5}
              placeholder="或者直接在此粘贴基线画布 JSON（v2 导出格式，≤2MB），然后点击「解析粘贴 JSON」"
              value={pasteText}
              onChange={(e) => {
                opSeqRef.current += 1;
                setPasteText(e.target.value);
              }}
              spellCheck={false}
              aria-label="粘贴基线画布 JSON"
              data-testid="diff-paste-textarea"
            />
            <button
              type="button"
              className="enhance-btn-secondary"
              disabled={!pasteText.trim()}
              onClick={handleParsePaste}
              data-testid="diff-parse-paste-btn"
            >
              解析粘贴 JSON
            </button>
          </div>

          {error && (
            <div className="enhance-status-box is-error" role="alert" data-testid="diff-error">
              {error}
            </div>
          )}

          {previewDiff && (
            <div className="enhance-diff-report" data-testid="diff-report">
              <div className="enhance-diff-summary-pills">
                <span className="diff-pill is-meta">
                  基线：{previewDiff.baselineProjectName} / {previewDiff.baselineSheetName}
                </span>
                <span className="diff-pill is-added">新增 {previewDiff.added.length}</span>
                <span className="diff-pill is-modified">修改 {previewDiff.modified.length}</span>
                <span className="diff-pill is-removed">删除 {previewDiff.removed.length}</span>
                <span className="diff-pill is-moved">仅位移 {previewDiff.moved.length}</span>
                <span className="diff-pill is-unchanged">未变 {previewDiff.unchangedCount}</span>
              </div>

              <div className="enhance-diff-list">
                {previewDiff.added.map((item) => (
                  <div key={`add-${item.id}`} className="enhance-diff-row is-added">
                    <span className="diff-tag">新增</span>
                    <strong>{item.name}</strong>
                    <span className="diff-id">{item.nodeType}</span>
                  </div>
                ))}
                {previewDiff.modified.map((item) => (
                  <div key={`mod-${item.id}`} className="enhance-diff-row is-modified">
                    <span className="diff-tag">修改</span>
                    <div className="diff-row-body">
                      <strong>{item.name}</strong>
                      <div className="diff-changes">
                        {item.changes.map((c, i) => (
                          <span key={i} className="diff-change-chip">
                            {c.field}：{c.before} → {c.after}
                          </span>
                        ))}
                      </div>
                    </div>
                  </div>
                ))}
                {previewDiff.removed.map((item) => (
                  <div key={`rem-${item.id}`} className="enhance-diff-row is-removed">
                    <span className="diff-tag">删除</span>
                    <strong>{item.name}</strong>
                    <span className="diff-id">{item.nodeType}</span>
                  </div>
                ))}
                {previewDiff.added.length === 0 &&
                  previewDiff.modified.length === 0 &&
                  previewDiff.removed.length === 0 && (
                    <div className="enhance-empty-tip">
                      两版语义节点完全一致{previewDiff.moved.length > 0 ? `（另有 ${previewDiff.moved.length} 个节点仅调整了位置）` : ''}。
                    </div>
                  )}
              </div>
            </div>
          )}
        </div>

        <div className="enhance-modal__footer">
          <button type="button" className="enhance-btn-secondary" onClick={onClose}>
            关闭
          </button>
          <button
            type="button"
            className="enhance-btn-primary"
            disabled={!baseline && !activeDiff}
            onClick={() => {
              if (baseline) {
                const targetSheet =
                  baseline.sheets.find((s) => s.id === selectedSheetId) ?? baseline.sheets[0];
                if (targetSheet) {
                  onApplyDiff(baseline, targetSheet.id);
                }
              }
              onClose();
            }}
            data-testid="diff-apply-btn"
          >
            在画布上高亮对比
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
