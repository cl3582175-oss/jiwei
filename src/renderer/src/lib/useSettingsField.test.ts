import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { parseHTML } from 'linkedom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { DraftView } from '@shared/knowledgeHealth'
import { createParsingDraft } from '../features/knowledgeHealth/parsingDraft'
import { settingsTransition, type SettingsField } from './settingsTransition'
import { useSettingsField } from './useSettingsField'

let root: Root

function Fields({ fields }: { fields: SettingsField[] }) {
  return createElement(
    'div',
    null,
    fields.map((field, index) => createElement(Field, { key: index, field, id: 'field-' + index }))
  )
}
function Field({ field, id }: { field: SettingsField; id: string }) {
  useSettingsField(id, field)
  return null
}
async function render(...fields: SettingsField[]) {
  await act(async () => root.render(createElement(Fields, { fields })))
}

beforeEach(() => {
  const dom = parseHTML('<html><body><div id="fields"></div></body></html>')
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  settingsTransition.continueEditing()
  root = createRoot(document.getElementById('fields')!)
})
afterEach(async () => {
  await act(async () => root.unmount())
  settingsTransition.continueEditing()
  vi.unstubAllGlobals()
})

it('retains a saved parsing draft through the mounted hook when ending the session without discarding or rewriting it', async () => {
  const ref = { vaultId: 'hook-vault', entityType: 'note' as const, entityId: 'note' },
    revisionId = 'original-revision',
    anchor = {
      rootRef: ref,
      sourceSnapshotHash: 'a'.repeat(64),
      revisionId,
      unitId: 'native-unit',
      view: 'original' as const,
      location: {
        kind: 'native' as const,
        recordId: ref.entityId,
        blockId: 'block',
        revisionId,
        precision: 'exact' as const,
        validationStatus: 'verified' as const
      }
    },
    draft: DraftView = {
      draftId: 'saved-draft',
      ref,
      baseRevisionId: revisionId,
      editSequence: 1,
      constraintIds: ['saved-constraint'],
      affectedUnitIds: ['native-unit'],
      validity: 'valid',
      conflicts: [],
      patches: [
        {
          type: 'aux_edit',
          operationId: 'saved-operation',
          baseRevisionId: revisionId,
          anchor,
          beforeHash: 'b'.repeat(64),
          unitRef: anchor,
          field: 'label',
          value: 'Saved human correction',
          origin: 'human',
          reason: 'HUMAN_REVIEW'
        }
      ],
      canUndo: false,
      canRedo: false
    },
    unexpected = async (): Promise<never> => {
      throw new Error('UNEXPECTED_DRAFT_API_CALL')
    },
    owner = createParsingDraft(ref, revisionId, draft, {
      loadDraft: unexpected,
      saveDraft: unexpected,
      editDraft: unexpected,
      discardDraft: unexpected,
      previewChange: unexpected,
      confirmChange: unexpected
    }),
    calls: string[] = []
  await render({
    kind: 'manual-draft',
    retentionScope: 'durable',
    dirty: owner.dirty,
    needsLeaveDecision: owner.needsLeaveDecision,
    flush: async () => {
      await owner.save()
    },
    discard: async () => {
      await owner.discard()
    }
  })
  expect(owner.dirty()).toBe(false)
  expect(owner.needsLeaveDecision()).toBe(true)
  expect(await settingsTransition.request('quit', () => void calls.push('left'), { sessionRetention: 'end' })).toBe(false)
  expect(settingsTransition.getSnapshot().manualDecision).toBe(true)
  expect(await settingsTransition.retainManualDraft()).toBe(true)
  expect(calls).toEqual(['left'])
  expect(owner.getSnapshot().draft).toEqual(draft)
  expect(owner.getSnapshot().patches).toEqual(draft.patches)
  expect(owner.dirty()).toBe(false)
})

it.each([undefined, 'session'] as const)('still requires explicit discard when the hook receives %s retention scope', async (scope) => {
  let draft = 'Unsaved session-only review',
    flushes = 0,
    exits = 0
  await render({
    kind: 'manual-draft',
    retentionScope: scope,
    dirty: () => !!draft,
    flush: async () => {
      flushes++
    },
    discard: () => {
      draft = ''
    }
  })
  expect(await settingsTransition.request('quit', () => void exits++, { sessionRetention: 'end' })).toBe(false)
  expect(await settingsTransition.retainManualDraft()).toBe(false)
  expect(settingsTransition.getSnapshot().error).toMatchObject({ message: 'SESSION_DRAFT_RETENTION_UNAVAILABLE' })
  expect(draft).toBe('Unsaved session-only review')
  expect(flushes).toBe(0)
  expect(exits).toBe(0)
  expect(await settingsTransition.discard()).toBe(true)
  expect(draft).toBe('')
  expect(exits).toBe(1)
})

it('uses the current retention scope getter while a session-ending decision is pending', async () => {
  let scope: SettingsField['retentionScope'] = 'durable',
    exits = 0
  await render({
    kind: 'manual-draft',
    get retentionScope() {
      return scope
    },
    dirty: () => true,
    flush: async () => {}
  })
  expect(await settingsTransition.request('quit', () => void exits++, { sessionRetention: 'end' })).toBe(false)
  scope = 'session'
  expect(await settingsTransition.retainManualDraft()).toBe(false)
  expect(exits).toBe(0)
  scope = 'durable'
  expect(await settingsTransition.retainManualDraft()).toBe(true)
  expect(exits).toBe(1)
})

it('uses replacement field metadata and callbacks after rerender without changing the registration key', async () => {
  const calls: string[] = []
  await render({ kind: 'manual-draft', dirty: () => true, flush: async () => void calls.push('old') })
  expect(await settingsTransition.request('quit', () => void calls.push('left'), { sessionRetention: 'end' })).toBe(false)
  await render({ kind: 'manual-draft', retentionScope: 'durable', dirty: () => true, flush: async () => void calls.push('current') })
  expect(await settingsTransition.retainManualDraft()).toBe(true)
  expect(calls).toEqual(['current', 'left'])
})

it('captures the protected snapshot after the mounted editor finishes saving', async () => {
  const calls: string[] = []
  await render(
    {
      kind: 'manual-draft',
      retentionScope: 'durable',
      flushAfterManualDrafts: true,
      dirty: () => false,
      flush: async () => void calls.push('snapshot')
    },
    {
      kind: 'manual-draft',
      retentionScope: 'durable',
      dirty: () => true,
      flush: async () => {
        await Promise.resolve()
        calls.push('editor saved')
      }
    }
  )
  expect(await settingsTransition.request('quit', () => void calls.push('left'), { sessionRetention: 'end' })).toBe(false)
  expect(await settingsTransition.retainManualDraft()).toBe(true)
  expect(calls).toEqual(['editor saved', 'snapshot', 'left'])
})

it('flushes the protected snapshot on a clean session end after the field enables deferred flushing on rerender', async () => {
  const calls: string[] = [],
    field: SettingsField = {
      kind: 'manual-draft',
      retentionScope: 'durable',
      dirty: () => false,
      flush: async () => void calls.push('snapshot')
    }
  await render(field)
  await render({ ...field, flushAfterManualDrafts: true })
  expect(await settingsTransition.request('quit', () => void calls.push('left'), { sessionRetention: 'end' })).toBe(true)
  expect(calls).toEqual(['snapshot', 'left'])
})
