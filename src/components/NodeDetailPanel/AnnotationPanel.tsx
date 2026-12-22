// P3E-3 批注面板（共享组件，纯 props 驱动；P3 亮洁卡片化 + 360px 适配）
//
// 设计要点（codex 06-取舍审锁定）：
// - NodeDetailPanel 顶层 "详情/批注" 二级 tab 切换（统一普通节点 + 分组节点）
// - 本组件为纯展示组件，hook 数据由上层 NodeDetailPanel 通过 props 传入
// - 7 条 UI 规则：表单顶部 / 列表正序 / resolve 按钮右上 / 默认隐藏 resolved
//   / resolved 灰度 + 显示解决人时间 / 错误 inline / 空状态引导文案
// - loading 不显示假空状态
// - 提交期间按钮 disabled 防双击；resolve/reopen 用 isAnnotationPending(id) 防重复

import { useMemo, useState } from 'react';
import type { Annotation, ApiError, CreateAnnotationInput } from '../../api/annotations';
import type { UserPublic } from '../../auth/api';
import { Card } from '../ui';

interface AnnotationPanelProps {
  sheetId: string;
  nodeId: string;
  annotations: Annotation[];
  nodeCreatorId: number | undefined;
  user: UserPublic | null;
  loading: boolean;
  fetchError: ApiError | null;
  enabled: boolean;
  isAnnotationPending: (id: number) => boolean;
  onCreate: (input: CreateAnnotationInput) => Promise<Annotation>;
  onResolve: (id: number) => Promise<void>;
  onReopen: (id: number) => Promise<void>;
}

function canCloseAnnotation(
  annotation: Annotation,
  user: UserPublic | null,
  nodeCreatorId: number | undefined,
): boolean {
  if (!user) return false;
  if (user.role === 'admin') return true;
  if (annotation.author_id === user.id) return true;
  if (nodeCreatorId !== undefined && nodeCreatorId === user.id) return true;
  return false;
}

function formatTime(ts: number | null): string {
  if (!ts) return '—';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatAuthorName(annotation: Pick<Annotation, 'author_id' | 'author_username'>): string {
  if (annotation.author_username) return annotation.author_username;
  if (annotation.author_id) return `用户 #${annotation.author_id}`;
  return '未知作者';
}

export function AnnotationPanel({
  sheetId,
  nodeId,
  annotations,
  nodeCreatorId,
  user,
  loading,
  fetchError,
  enabled,
  isAnnotationPending,
  onCreate,
  onResolve,
  onReopen,
}: AnnotationPanelProps) {
  const [draft, setDraft] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [createError, setCreateError] = useState<ApiError | null>(null);
  const [showResolved, setShowResolved] = useState(false);
  const [mutationError, setMutationError] = useState<{ id: number; error: ApiError } | null>(null);

  const { unresolved, resolved } = useMemo(() => {
    const u: Annotation[] = [];
    const r: Annotation[] = [];
    for (const a of annotations) {
      (a.status === 'unresolved' ? u : r).push(a);
    }
    return { unresolved: u, resolved: r };
  }, [annotations]);

  if (!enabled) {
    return (
      <Card title="批注暂不可用">
        <div className="hint-text">
          {!user
            ? '请先登录以查看和添加批注。'
            : '画布尚未加载完成或未连接到服务端，请稍候。'}
        </div>
      </Card>
    );
  }

  const handleSubmit = async () => {
    const content = draft.trim();
    if (!content) {
      setCreateError({ status: 0, error: 'empty', message: '批注内容不能为空' });
      return;
    }
    setSubmitting(true);
    setCreateError(null);
    try {
      await onCreate({ sheetId, nodeId, content });
      setDraft('');
    } catch (e) {
      setCreateError(e as ApiError);
    } finally {
      setSubmitting(false);
    }
  };

  const handleResolve = async (id: number) => {
    setMutationError(null);
    try {
      await onResolve(id);
    } catch (e) {
      setMutationError({ id, error: e as ApiError });
    }
  };

  const handleReopen = async (id: number) => {
    setMutationError(null);
    try {
      await onReopen(id);
    } catch (e) {
      setMutationError({ id, error: e as ApiError });
    }
  };

  const draftLength = draft.trim().length;
  const draftOverLimit = draftLength > 2000;

  return (
    <div className="annotation-panel">
      <Card title="新增批注">
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="写一条批注…（支持纯文本，1-2000 字符）"
          rows={3}
          className={`annotation-textarea${draftOverLimit ? ' over-limit' : ''}`}
          disabled={submitting}
        />
        <div className="annotation-form-footer">
          <span className={`annotation-char-count${draftOverLimit ? ' over-limit' : ''}`}>
            {draftLength} / 2000
          </span>
          <button
            type="button"
            className="annotation-submit-btn"
            onClick={handleSubmit}
            disabled={submitting || draftLength === 0 || draftOverLimit}
          >
            {submitting ? '发布中…' : '发布批注'}
          </button>
        </div>
        {createError && (
          <ErrorBanner error={createError} onDismiss={() => setCreateError(null)} />
        )}
      </Card>

      <Card
        title={`批注（未解决 ${unresolved.length} / 已解决 ${resolved.length}）`}
        extra={
          resolved.length > 0 ? (
            <label className="annotation-toggle-resolved">
              <input
                type="checkbox"
                checked={showResolved}
                onChange={(e) => setShowResolved(e.target.checked)}
              />
              显示已解决
            </label>
          ) : null
        }
      >
        {fetchError && <ErrorBanner error={fetchError} />}
        {loading && annotations.length === 0 ? (
          <div className="empty-hint">
            <div className="hint-text">加载中…</div>
          </div>
        ) : annotations.length === 0 ? (
          <div className="empty-hint">
            <div className="hint-text">暂无批注，添加第一条吧。</div>
          </div>
        ) : unresolved.length === 0 && !showResolved ? (
          <div className="empty-hint">
            <div className="hint-text">当前无未解决批注，可勾选右上角查看已解决记录。</div>
          </div>
        ) : (
          <div className="annotation-list">
            {unresolved.map((a) => (
              <AnnotationItem
                key={a.id}
                annotation={a}
                canClose={canCloseAnnotation(a, user, nodeCreatorId)}
                isPending={isAnnotationPending(a.id)}
                mutationError={mutationError?.id === a.id ? mutationError.error : null}
                onResolve={handleResolve}
                onReopen={handleReopen}
                onDismissError={() => setMutationError(null)}
              />
            ))}
            {showResolved &&
              resolved.map((a) => (
                <AnnotationItem
                  key={a.id}
                  annotation={a}
                  canClose={canCloseAnnotation(a, user, nodeCreatorId)}
                  isPending={isAnnotationPending(a.id)}
                  mutationError={mutationError?.id === a.id ? mutationError.error : null}
                  onResolve={handleResolve}
                  onReopen={handleReopen}
                  onDismissError={() => setMutationError(null)}
                />
              ))}
          </div>
        )}
      </Card>
    </div>
  );
}

interface AnnotationItemProps {
  annotation: Annotation;
  canClose: boolean;
  isPending: boolean;
  mutationError: ApiError | null;
  onResolve: (id: number) => void;
  onReopen: (id: number) => void;
  onDismissError: () => void;
}

function getCollapsedContent(content: string): { collapsed: string; tooLong: boolean } {
  const lines = content.split('\n');
  const overLines = lines.length > 6;
  const overChars = content.length > 200;
  if (!overLines && !overChars) {
    return { collapsed: content, tooLong: false };
  }
  const byLines = overLines ? lines.slice(0, 6).join('\n') + '…' : content;
  const byChars = overChars ? content.slice(0, 200) + '…' : content;
  const collapsed = byChars.length <= byLines.length ? byChars : byLines;
  return { collapsed, tooLong: true };
}

function AnnotationItem({
  annotation,
  canClose,
  isPending,
  mutationError,
  onResolve,
  onReopen,
  onDismissError,
}: AnnotationItemProps) {
  const [expanded, setExpanded] = useState(false);
  const isResolved = annotation.status === 'resolved';
  const { collapsed: collapsedContent, tooLong } = getCollapsedContent(annotation.content);
  const displayContent = !expanded && tooLong ? collapsedContent : annotation.content;

  return (
    <div className={`annotation-item${isResolved ? ' resolved' : ''}`}>
      <div className="annotation-item-head">
        <div className="annotation-meta">
          <span className="annotation-author">{formatAuthorName(annotation)}</span>
          {' · '}
          {formatTime(annotation.created_at)}
          {isResolved && (
            <div>
              由{' '}
              <strong>
                {annotation.resolved_by_username ||
                  (annotation.resolved_by ? `用户 #${annotation.resolved_by}` : '—')}
              </strong>{' '}
              于 {formatTime(annotation.resolved_at)} 解决
            </div>
          )}
        </div>
        {canClose && (
          <button
            type="button"
            className="panel-mini-btn"
            onClick={() => (isResolved ? onReopen(annotation.id) : onResolve(annotation.id))}
            disabled={isPending}
          >
            {isPending ? '处理中' : isResolved ? '重开' : '解决'}
          </button>
        )}
      </div>
      <div className="annotation-body">{displayContent}</div>
      {tooLong && (
        <button
          type="button"
          className="annotation-expand-btn"
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? '收起' : '展开'}
        </button>
      )}
      {mutationError && <ErrorBanner error={mutationError} onDismiss={onDismissError} />}
    </div>
  );
}

interface ErrorBannerProps {
  error: ApiError;
  onDismiss?: () => void;
}

function ErrorBanner({ error, onDismiss }: ErrorBannerProps) {
  const message = error.message || formatErrorCode(error.error) || '操作失败';
  return (
    <div className="annotation-error-inline" role="alert">
      <span>{message}</span>
      {onDismiss && (
        <button
          type="button"
          className="annotation-error-dismiss"
          onClick={onDismiss}
          title="关闭"
          aria-label="关闭错误提示"
        >
          ×
        </button>
      )}
    </div>
  );
}

function formatErrorCode(code: string): string | null {
  switch (code) {
    case 'unresolved_limit':
      return '该节点未解决批注已达上限 100 条，请先解决部分再继续。';
    case 'total_limit':
      return '该节点批注总数已达上限 500 条。';
    case 'node_not_found':
      return '节点不存在（可能已被删除或保存未完成）。';
    case 'forbidden_close_annotation':
      return '仅批注作者、节点创建者或管理员可关闭/重开此批注。';
    case 'forbidden':
      return '没有权限。';
    case 'unauthorized':
      return '请先登录。';
    case 'not_found':
      return '批注不存在或已被删除。';
    case 'annotation_mutation_pending':
      return '该批注上一个操作还在进行中。';
    case 'annotation_not_in_cache':
      return '该批注不在本地缓存中（请刷新后重试）。';
    case 'not_ready':
      return '画布尚未就绪。';
    case 'invalid_input':
      return '输入不合法。';
    case 'empty':
      return '内容不能为空。';
    case 'network_error':
      return '网络错误，请检查连接。';
    default:
      return null;
  }
}
