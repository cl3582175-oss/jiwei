import { chatStorage } from './ai/chatStorage'
import { loadSkill, type SkillLoadOptions } from './ai/skills'
import { getReflection, reflectionDocText, reflectionMaterial } from './reflection'
import { createReflectionEvidenceScope } from './reflectionEvidence'
import { getSqlite } from '../db'
import { readEvidenceText } from './ai/evidenceReader'
import { selectedContextHits } from './ai/selectedContext'
import type { RequestReadSession } from './ai/requestReadSession'
import type { EvidenceDependencyGraph } from '@shared/ragCore'
import type { SearchHit } from '@shared/types'
import type { ActionEvidenceInput } from './actionEvidence'
import { skillPreferences } from './memory'
import { asExternalData, externalDataRule } from './agent/wrap'

// 复盘追问：一个 kind = reflection 的对话，AI 按技能 reflection-coach 一次问一个问题。
// 素材包只有在实际输入与权限仍有效时才复用；复盘正文每轮使用本轮捕获的原件。

export interface CoachMeta {
  reflectionId: string
  /** 素材包文字（输入或权限改变后重建） */
  material?: string
  title?: string
  materialDependencies?: EvidenceDependencyGraph
  materialInputHash?: string
}

export function ensureCoachMaterial(
  conversationId: string,
  meta: CoachMeta,
  options: {
    includePersonal?: boolean
    onInput?(input: { graph: EvidenceDependencyGraph; assertCurrent(): void; actionInputs: readonly ActionEvidenceInput[] }): void
  } = {}
): CoachMeta {
  const storage = chatStorage(),
    r = getReflection(meta.reflectionId),
    scope = createReflectionEvidenceScope(options.includePersonal)
  if (!r?.noteId || !scope.root('note', r.noteId, { view: 'reflection_identity', reflection: r }))
    throw new Error('REFLECTION_INPUT_UNAVAILABLE')
  scope.watch('reflection:' + r.id, () => getSqlite().prepare('SELECT * FROM reviews WHERE id=?').get(r.id))
  // Rebuild from owning records before consulting any old cache. Serialized
  // material/dependency fields are provenance facts, never permission grants.
  const material = reflectionMaterial(meta.reflectionId, scope).text,
    next: CoachMeta = {
      ...meta,
      material,
      title: r.title,
      materialDependencies: scope.dependencies(),
      materialInputHash: scope.fingerprint
    }
  scope.assertCurrent()
  if (
    meta.material !== material ||
    meta.title !== r.title ||
    meta.materialInputHash !== next.materialInputHash ||
    !meta.materialDependencies
  )
    storage.updateConversation(conversationId, { meta: JSON.stringify(next) })
  options.onInput?.({ graph: next.materialDependencies!, assertCurrent: scope.assertCurrent, actionInputs: scope.actionInputs })
  return next
}

export function coachPrompt(
  meta: CoachMeta,
  zh: boolean,
  options: SkillLoadOptions = {}
): { system: string; data: string; memory: string[] } {
  const preferences = options.includePreferences === false ? [] : skillPreferences('reflection-coach', options),
    preferenceText = preferences.map((text) => '- ' + text).join('\n'),
    memory = preferenceText
      ? [
          `${zh ? '用户对这个技能的偏好' : "User's preferences for this skill"}：\n${asExternalData('skill-preferences', preferenceText, { maxChars: preferenceText.length, overflow: 'reject' })}`
        ]
      : [],
    title = meta.title ?? '',
    material = meta.material || (zh ? '（这段时间没有学习记录）' : '(no records)')
  return {
    system: [
      loadSkill('reflection-coach', zh, { includePreferences: false }),
      externalDataRule(zh),
      zh ? '始终用简体中文，像对话一样说话。' : 'Always answer in English, conversationally.'
    ].join('\n\n'),
    data: [
      `${zh ? '本次复盘' : 'This reflection'}：\n${asExternalData('reflection-identity', title, { maxChars: title.length, overflow: 'reject' })}`,
      `${zh ? '素材包' : 'Material'}：\n${asExternalData('reflection-material', material, { maxChars: material.length, overflow: 'reject' })}`,
      ...memory
    ].join('\n\n'),
    memory
  }
}

export function coachTurn(
  meta: CoachMeta,
  text: string,
  zh: boolean,
  reader: RequestReadSession,
  onEvidence: (hits: SearchHit[]) => void
): string {
  const reflection = getReflection(meta.reflectionId)
  if (!reflection?.noteId) throw new Error('REFLECTION_INPUT_UNAVAILABLE')
  const view = readEvidenceText(reader, { vaultId: reader.vaultId, entityType: 'note', entityId: reflection.noteId }),
    body = view.nativeNote ? reflectionDocText(view.nativeNote.doc, zh) : view.units.map((unit) => unit.text ?? '').join('\n\n')
  onEvidence(selectedContextHits(reader, view))
  const content = body || (zh ? '（还没写）' : '(empty)')
  return `${zh ? '当前复盘' : 'Current reflection'}：\n${asExternalData('current-reflection', content, { maxChars: content.length, overflow: 'reject' })}\n\n${zh ? '用户' : 'User'}：${text}`
}
