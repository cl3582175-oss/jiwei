import { createInstance } from 'i18next'
import { knowledgeHealthEn, knowledgeHealthZh } from './messages'

export async function healthTranslationFixture(language: 'en' | 'zh-CN') {
  const i18n = createInstance()
  await i18n.init({
    lng: language,
    initAsync: false,
    fallbackLng: 'zh-CN',
    resources: {
      en: { translation: { knowledgeHealth: knowledgeHealthEn } },
      'zh-CN': { translation: { knowledgeHealth: knowledgeHealthZh } }
    },
    interpolation: { escapeValue: false }
  })
  return { useTranslation: () => ({ i18n, t: i18n.t }) }
}
