import { useTranslation } from 'react-i18next'
import type { knowledgeHealthZh } from './messages'

type HealthTextSection = keyof typeof knowledgeHealthZh
export type HealthText = (key: string, values?: Record<string, string | number>) => string

export function useHealthText(section: HealthTextSection, fallbackKey?: string): HealthText {
  const { t } = useTranslation()
  const prefix = `knowledgeHealth.${section}.`
  return (key, values) => t(prefix + key, { ...values, defaultValue: fallbackKey ? t(prefix + fallbackKey) : key })
}
