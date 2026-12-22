import type { ReactNode } from 'react';
import './ui.css';

export interface CardProps {
  title?: ReactNode;
  extra?: ReactNode;
  children: ReactNode;
  className?: string;
}

export function Card({ title, extra, children, className }: CardProps) {
  return (
    <section className={className ? `ui-card ${className}` : 'ui-card'}>
      {(title != null || extra != null) && (
        <header className="ui-card-header">
          {title != null && <h4 className="ui-card-title">{title}</h4>}
          {extra != null && <div className="ui-card-extra">{extra}</div>}
        </header>
      )}
      <div className="ui-card-body">{children}</div>
    </section>
  );
}
