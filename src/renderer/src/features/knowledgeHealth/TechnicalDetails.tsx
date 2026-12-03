import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'

export function TechnicalDetails({ children }: { children: ReactNode }) {
  const { t } = useTranslation()
  return (
    <details className="min-w-0 break-words text-xs">
      <summary>{t('knowledgeHealth.overview.technicalDetails')}</summary>
      <div>{children}</div>
    </details>
  )
}
