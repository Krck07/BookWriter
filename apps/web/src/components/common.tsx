import React, { useEffect } from 'react';
import { docToXhtml, markdownToDoc } from '@bookwriter/core';
import { errorHint, errorMessage } from '../lib/api';

const modalStack: symbol[] = [];

export function Modal({
  title,
  onClose,
  children,
  footer,
  size,
}: {
  title: React.ReactNode;
  onClose: () => void;
  children: React.ReactNode;
  footer?: React.ReactNode;
  size?: 'lg' | 'xl';
}) {
  useEffect(() => {
    const token = Symbol('modal');
    modalStack.push(token);
    const onKey = (e: KeyboardEvent) => {
      // Only the topmost stacked modal handles Escape.
      if (e.key === 'Escape' && modalStack[modalStack.length - 1] === token) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      const i = modalStack.lastIndexOf(token);
      if (i >= 0) modalStack.splice(i, 1);
    };
  }, [onClose]);
  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${size === 'lg' ? 'modal-lg' : size === 'xl' ? 'modal-xl' : ''}`} role="dialog" aria-modal="true">
        <div className="modal-head">
          <h3>{title}</h3>
          <button className="btn btn-ghost btn-icon" onClick={onClose} aria-label="Close">
            ✕
          </button>
        </div>
        <div className="modal-body scroll-thin">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>
  );
}

export function ConfirmDialog({
  title,
  message,
  confirmLabel = 'Confirm',
  danger,
  busy,
  onConfirm,
  onCancel,
  children,
}: {
  title: string;
  message: React.ReactNode;
  confirmLabel?: string;
  danger?: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onCancel: () => void;
  children?: React.ReactNode;
}) {
  return (
    <Modal
      title={title}
      onClose={onCancel}
      footer={
        <>
          <button className="btn" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button className={`btn ${danger ? 'btn-danger-solid' : 'btn-primary'}`} onClick={onConfirm} disabled={busy}>
            {busy ? 'Working…' : confirmLabel}
          </button>
        </>
      }
    >
      <div style={{ fontSize: 14 }}>{message}</div>
      {children}
    </Modal>
  );
}

export function Badge({ color = 'neutral', children }: { color?: string; children: React.ReactNode }) {
  return <span className={`badge badge-${color}`}>{children}</span>;
}

export function statusColor(status: string): string {
  switch (status) {
    case 'completed':
    case 'accepted':
    case 'current':
    case 'active':
    case 'canon':
    case 'ok':
      return 'ok';
    case 'failed':
    case 'conflict':
    case 'error':
    case 'rejected':
      return 'danger';
    case 'running':
    case 'queued':
    case 'pending':
    case 'partially_accepted':
    case 'needs_review':
      return 'accent';
    case 'cancelled':
    case 'interrupted':
    case 'superseded':
    case 'archived':
      return 'neutral';
    case 'missing':
    case 'stale':
    case 'planned':
      return 'gold';
    case 'drafted':
      return 'teal';
    case 'final':
      return 'purple';
    default:
      return 'neutral';
  }
}

export function StatusBadge({ status }: { status: string }) {
  return <Badge color={statusColor(status)}>{(status || '').replace(/_/g, ' ')}</Badge>;
}

export function Tabs({ tabs, value, onChange }: { tabs: Array<{ id: string; label: React.ReactNode }>; value: string; onChange: (id: string) => void }) {
  return (
    <div className="tabs">
      {tabs.map((t) => (
        <button key={t.id} className={`tab ${value === t.id ? 'active' : ''}`} onClick={() => onChange(t.id)}>
          {t.label}
        </button>
      ))}
    </div>
  );
}

export function Segmented<T extends string>({ options, value, onChange }: { options: Array<{ value: T; label: string }>; value: T; onChange: (v: T) => void }) {
  return (
    <div className="seg">
      {options.map((o) => (
        <button key={o.value} className={value === o.value ? 'active' : ''} onClick={() => onChange(o.value)} type="button">
          {o.label}
        </button>
      ))}
    </div>
  );
}

export function MarkdownView({ markdown, className }: { markdown: string; className?: string }) {
  let html = '';
  try {
    html = docToXhtml(markdownToDoc(markdown || ''));
  } catch {
    html = `<p>${(markdown || '').replace(/</g, '&lt;')}</p>`;
  }
  return <div className={`prose-preview ${className ?? ''}`} dangerouslySetInnerHTML={{ __html: html }} />;
}

export function ErrorBox({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  if (!error) return null;
  const hint = errorHint(error);
  return (
    <div className="alert alert-error">
      <div className="row-between">
        <div>
          <strong>{errorMessage(error)}</strong>
          {hint && <div className="small" style={{ marginTop: 3, opacity: 0.9 }}>{hint}</div>}
        </div>
        {onRetry && (
          <button className="btn btn-sm" onClick={onRetry}>
            Retry
          </button>
        )}
      </div>
    </div>
  );
}

export function Loading({ label = 'Loading…' }: { label?: string }) {
  return (
    <div className="row muted" style={{ padding: 24, justifyContent: 'center' }}>
      <span className="spinner" /> {label}
    </div>
  );
}

export function Field({ label, hint, children, required }: { label: React.ReactNode; hint?: string; children: React.ReactNode; required?: boolean }) {
  return (
    <div className="field">
      <label className="label">
        {label}
        {required ? ' *' : ''}
      </label>
      {children}
      {hint && <div className="hint">{hint}</div>}
    </div>
  );
}

export function JsonView({ value }: { value: unknown }) {
  return (
    <pre className="mono panel-soft" style={{ overflow: 'auto', maxHeight: 360, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
      {typeof value === 'string' ? value : JSON.stringify(value, null, 2)}
    </pre>
  );
}
