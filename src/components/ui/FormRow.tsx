import type { ReactNode } from 'react';
import './ui.css';

export interface FormRowProps {
  label: ReactNode;
  hint?: ReactNode;
  inline?: boolean;
  children: ReactNode;
  className?: string;
}

export function FormRow({ label, hint, inline = false, children, className }: FormRowProps) {
  const cls = ['ui-form-row', inline ? 'inline' : '', className || ''].filter(Boolean).join(' ');
  return (
    <div className={cls}>
      <div className="ui-form-label">{label}</div>
      <div className="ui-form-control">{children}</div>
      {hint != null && <div className="ui-form-hint">{hint}</div>}
    </div>
  );
}
