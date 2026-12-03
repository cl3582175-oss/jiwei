import type { HTMLAttributes, ReactNode } from 'react'
/** Escaped text only; source content never becomes executable HTML or Markdown. */
export function TextSegment({
  kind,
  text,
  children,
  verbatim = false,
  ...props
}: HTMLAttributes<HTMLElement> & { kind: string; text: string; children?: ReactNode; verbatim?: boolean }) {
  if (kind === 'heading')
    return (
      <h3 {...props}>
        {children}
        {verbatim ? text : text.replace(/^#+\s*/, '')}
      </h3>
    )
  if (kind === 'code') return <pre {...props}>{verbatim ? text : text.replace(/^`{3,}[^\n]*\n/, '').replace(/\n`{3,}$/, '')}</pre>
  return (
    <p {...props}>
      {children}
      {text}
    </p>
  )
}
