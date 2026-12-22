import type { ReactNode } from 'react';
import './ui.css';

export type ChipTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger';

export interface ChipProps {
  tone?: ChipTone;
  children: ReactNode;
  className?: string;
  title?: string;
}

export function Chip({ tone = 'neutral', children, className, title }: ChipProps) {
  const cls = ['ui-chip', tone !== 'neutral' ? `ui-chip-${tone}` : '', className || '']
    .filter(Boolean)
    .join(' ');
  return (
    <span className={cls} title={title}>
      {children}
    </span>
  );
}
