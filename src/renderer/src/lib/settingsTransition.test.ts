import { describe, expect, it } from 'vitest'
import { createSettingsTransition } from './settingsTransition'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((yes) => {
    resolve = yes
  })
  return { promise, resolve }
}

it('captures the durable manual snapshot after every editor has settled and blocks exit if Main retention fails', async () => {
  const transition = createSettingsTransition(),
    editing = deferred(),
    saved: string[] = []
  let value = 'before in-flight editor settles',
    left = 0,
    fail = true
  transition.register('protected-owner', {
    kind: 'manual-draft',
    retentionScope: 'durable',
    flushAfterManualDrafts: true,
    dirty: () => true,
    needsLeaveDecision: () => false,
    flush: async () => {
      saved.push(value)
      if (fail) throw new Error('MAIN_RETENTION_FAILED')
    }
  })
  transition.register('editor', {
    kind: 'manual-draft',
    retentionScope: 'durable',
    dirty: () => true,
    flush: async () => {
      await editing.promise
      value = 'complete settled manual text'
    }
  })
  expect(
    await transition.request(
      'quit',
      () => {
        left++
      },
      { sessionRetention: 'end' }
    )
  ).toBe(false)
  const retaining = transition.retainManualDraft()
  await Promise.resolve()
  expect(saved).toEqual([])
  editing.resolve()
  expect(await retaining).toBe(false)
  expect(saved).toEqual(['complete settled manual text'])
  expect(left).toBe(0)
  expect(transition.isCurrentIntent('quit')).toBe(true)
  fail = false
  expect(await transition.retainManualDraft()).toBe(true)
  expect(left).toBe(1)
})
it('requires an explicit manual choice if a previously unopened retained snapshot cannot be read during exit', async () => {
  const transition = createSettingsTransition()
  let failed = false,
    discarded = false,
    left = 0
  transition.register('protected-owner', {
    kind: 'manual-draft',
    retentionScope: 'durable',
    flushAfterManualDrafts: true,
    dirty: () => failed,
    needsLeaveDecision: () => failed,
    flush: async () => {
      if (!discarded) {
        failed = true
        throw new Error('MANUAL_DRAFT_RESTORE_FAILED')
      }
    },
    discard: async () => {
      discarded = true
      failed = false
    }
  })
  expect(
    await transition.request(
      'quit',
      () => {
        left++
      },
      { sessionRetention: 'end' }
    )
  ).toBe(false)
  expect(transition.getSnapshot().manualDecision).toBe(true)
  expect(left).toBe(0)
  expect(await transition.discard()).toBe(true)
  expect(discarded).toBe(true)
  expect(left).toBe(1)
})
it('persists the remaining snapshot after explicit manual discard, and also on a clean session end', async () => {
  const transition = createSettingsTransition(),
    saved: string[] = []
  let value = 'user text',
    left = 0
  transition.register('protected-owner', {
    kind: 'manual-draft',
    retentionScope: 'durable',
    flushAfterManualDrafts: true,
    dirty: () => !!value,
    needsLeaveDecision: () => false,
    flush: async () => {
      saved.push(value)
    }
  })
  transition.register('editor', {
    kind: 'manual-draft',
    retentionScope: 'durable',
    dirty: () => !!value,
    flush: async () => {},
    discard: () => {
      value = ''
    }
  })
  expect(
    await transition.request(
      'quit',
      () => {
        left++
      },
      { sessionRetention: 'end' }
    )
  ).toBe(false)
  expect(await transition.discard()).toBe(true)
  expect(saved).toEqual([''])
  expect(
    await transition.request(
      'quit-again',
      () => {
        left++
      },
      { sessionRetention: 'end' }
    )
  ).toBe(true)
  expect(saved).toEqual(['', ''])
  expect(left).toBe(2)
})

describe('settings leave barrier', () => {
  it.each(['vault-switch', 'quit'])(
    'refuses session-only retain before the real %s destination can clear the draft',
    async (destination) => {
      const transition = createSettingsTransition()
      let draft = 'UNSAVED HUMAN REVIEW',
        flushes = 0,
        commits = 0
      transition.register('review', {
        kind: 'manual-draft',
        retentionScope: 'session',
        dirty: () => !!draft,
        flush: async () => {
          flushes++
        },
        discard: async () => {
          draft = ''
        }
      })
      const leave = () =>
        transition.request(
          destination,
          () => {
            commits++
            draft = ''
          },
          { sessionRetention: 'end' }
        )
      expect(await leave()).toBe(false)
      expect(transition.getSnapshot().manualDecision).toBe(true)
      expect(await transition.retainManualDraft()).toBe(false)
      expect(transition.getSnapshot()).toMatchObject({
        manualDecision: true,
        pending: false,
        error: expect.objectContaining({ message: 'SESSION_DRAFT_RETENTION_UNAVAILABLE' })
      })
      expect(draft).toBe('UNSAVED HUMAN REVIEW')
      expect(flushes).toBe(0)
      expect(commits).toBe(0)
      transition.continueEditing()
      expect(draft).toBe('UNSAVED HUMAN REVIEW')
      expect(await leave()).toBe(false)
      expect(await transition.discard()).toBe(true)
      expect(draft).toBe('')
      expect(commits).toBe(1)
      expect(flushes).toBe(0)
    }
  )
  it('asks again for a previously retained session draft when the new intent ends that session', async () => {
    const transition = createSettingsTransition()
    let draft = 'RETAINED IN THIS SESSION',
      commits = 0
    transition.register('retained-review', {
      kind: 'manual-draft',
      dirty: () => !!draft,
      needsLeaveDecision: () => false,
      flush: async () => {},
      discard: () => {
        draft = ''
      }
    })
    expect(
      await transition.request('same-session-page', () => {
        commits++
      })
    ).toBe(true)
    expect(
      await transition.request(
        'vault-switch',
        () => {
          commits++
          draft = ''
        },
        { sessionRetention: 'end', preservesManualDraft: true }
      )
    ).toBe(false)
    expect(await transition.retainManualDraft()).toBe(false)
    expect(draft).toBe('RETAINED IN THIS SESSION')
    expect(commits).toBe(1)
  })
  it('allows a durable representation draft to finish persistence before ending the session', async () => {
    const transition = createSettingsTransition(),
      calls: string[] = []
    transition.register('representation', {
      kind: 'manual-draft',
      retentionScope: 'durable',
      dirty: () => true,
      flush: async () => {
        calls.push('persisted')
      }
    })
    expect(
      await transition.request(
        'vault-switch',
        () => {
          calls.push('switched')
        },
        { sessionRetention: 'end' }
      )
    ).toBe(false)
    expect(await transition.retainManualDraft()).toBe(true)
    expect(calls).toEqual(['persisted', 'switched'])
  })
  it('rechecks a newer session-ending intent after an ordinary retain has already started flushing', async () => {
    const transition = createSettingsTransition(),
      saving = deferred(),
      calls: string[] = []
    let entered!: () => void
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    transition.register('review', {
      kind: 'manual-draft',
      dirty: () => true,
      flush: async () => {
        entered()
        await saving.promise
        calls.push('session cached')
      }
    })
    await transition.request('destination', () => {
      calls.push('ordinary leave')
    })
    const keeping = transition.retainManualDraft()
    await started
    const ending = transition.request(
      'destination',
      () => {
        calls.push('session cleared')
      },
      { sessionRetention: 'end' }
    )
    saving.resolve()
    expect(await keeping).toBe(false)
    expect(await ending).toBe(false)
    expect(calls).toEqual(['session cached'])
    expect(transition.getSnapshot()).toMatchObject({
      manualDecision: true,
      error: expect.objectContaining({ message: 'SESSION_DRAFT_RETENTION_UNAVAILABLE' })
    })
  })
  it('asks before leaving a saved manual draft and never automatically flushes it', async () => {
    const transition = createSettingsTransition(),
      calls: string[] = []
    transition.register('health.manual', {
      kind: 'manual-draft',
      dirty: () => false,
      needsLeaveDecision: () => true,
      flush: async () => {
        calls.push('save draft')
      },
      discard: async () => {
        calls.push('discard draft')
      }
    })
    expect(transition.isClean()).toBe(false)
    expect(
      await transition.request('close', () => {
        calls.push('leave')
      })
    ).toBe(false)
    expect(transition.getSnapshot()).toMatchObject({ pending: false, manualDecision: true, error: null })
    expect(calls).toEqual([])
    transition.continueEditing()
    expect(await transition.retainManualDraft()).toBe(false)
    expect(calls).toEqual([])
    await transition.request('close', () => {
      calls.push('leave')
    })
    expect(await transition.retainManualDraft()).toBe(true)
    expect(calls).toEqual(['save draft', 'leave'])
  })
  it('retains manual draft failures on the current page and retries only after an explicit choice', async () => {
    const transition = createSettingsTransition(),
      calls: string[] = []
    let failed = true
    transition.register('health.manual', {
      kind: 'manual-draft',
      dirty: () => true,
      flush: async () => {
        if (failed) throw new Error('disk full')
        calls.push('saved')
      }
    })
    await transition.request('vault', () => {
      calls.push('switched')
    })
    expect(await transition.retainManualDraft()).toBe(false)
    expect(transition.getSnapshot()).toMatchObject({ manualDecision: true, pending: false })
    expect(calls).toEqual([])
    failed = false
    expect(await transition.retainManualDraft()).toBe(true)
    expect(calls).toEqual(['saved', 'switched'])
  })
  it('discards only manual work while preserving ordinary setting saves', async () => {
    const transition = createSettingsTransition(),
      calls: string[] = []
    transition.register('health.manual', {
      kind: 'manual-draft',
      dirty: () => true,
      flush: async () => {
        calls.push('manual save')
      },
      discard: async () => {
        calls.push('manual discard')
      }
    })
    transition.register('normal', {
      dirty: () => true,
      flush: async () => {
        calls.push('settings save')
      },
      discard: () => {
        calls.push('settings discard')
      }
    })
    await transition.request('other-tab', () => {
      calls.push('left')
    })
    expect(await transition.discard()).toBe(true)
    expect(calls).toEqual(['manual discard', 'settings save', 'left'])
  })
  it('saves layout preferences without flushing manual changes and still guards a newer leave intent', async () => {
    const transition = createSettingsTransition(),
      saving = deferred(),
      calls: string[] = []
    transition.register('health.manual', {
      kind: 'manual-draft',
      dirty: () => true,
      flush: async () => {
        calls.push('manual save')
      }
    })
    transition.register('layout', { dirty: () => true, flush: () => saving.promise })
    const layout = transition.request(
      'layout',
      () => {
        calls.push('layout')
      },
      { preservesManualDraft: true }
    )
    await Promise.resolve()
    await Promise.resolve()
    const leave = transition.request('close', () => {
      calls.push('left')
    })
    expect(layout).toBe(leave)
    saving.resolve()
    expect(await leave).toBe(false)
    expect(calls).toEqual([])
    expect(transition.getSnapshot().manualDecision).toBe(true)
  })
  it('discards a failed layout preference without discarding the preserved working draft', async () => {
    const transition = createSettingsTransition(),
      calls: string[] = []
    let preferenceDirty = false
    transition.register('manual', {
      kind: 'manual-draft',
      dirty: () => true,
      flush: async () => {
        calls.push('manual save')
      },
      discard: () => {
        calls.push('manual discard')
      }
    })
    transition.register('layout', {
      dirty: () => preferenceDirty,
      flush: async () => {},
      discard: () => {
        preferenceDirty = false
        calls.push('layout discard')
      }
    })
    let applied = false
    expect(
      await transition.request(
        'layout',
        () => {
          if (applied) return
          applied = true
          preferenceDirty = true
          throw new Error('layout save failed')
        },
        { preservesManualDraft: true }
      )
    ).toBe(false)
    expect(transition.getSnapshot()).toMatchObject({ manualDecision: false, pending: false })
    expect(await transition.discard()).toBe(true)
    expect(calls).toEqual(['layout discard'])
    expect(preferenceDirty).toBe(false)
  })
  it.each(['retain', 'continue', 'discard'] as const)(
    'discards failed ordinary settings before the %s manual decision for a newer leave',
    async (choice) => {
      const transition = createSettingsTransition(),
        pending = deferred(),
        calls: string[] = []
      let preferenceDirty = false,
        writes = 0
      const preferenceField = {
        dirty: () => preferenceDirty,
        flush: async () => {
          if (!preferenceDirty) return
          writes++
          throw new Error('layout save failed')
        },
        discard: () => {
          preferenceDirty = false
          calls.push('layout discard')
        }
      }
      transition.register('layout', preferenceField)
      transition.register('manual', {
        kind: 'manual-draft',
        dirty: () => true,
        flush: async () => {
          calls.push('manual save')
        },
        discard: () => {
          calls.push('manual discard')
        }
      })
      let entered!: () => void
      const entering = new Promise<void>((resolve) => {
        entered = resolve
      })
      const preference = transition.request(
        'layout',
        async () => {
          preferenceDirty = true
          entered()
          await pending.promise
          await preferenceField.flush()
        },
        { preservesManualDraft: true }
      )
      await entering
      const leave = transition.request('close', () => {
        calls.push('left')
      })
      pending.resolve()
      expect(await preference).toBe(false)
      expect(await leave).toBe(false)
      expect(await transition.discard()).toBe(false)
      expect(transition.getSnapshot()).toMatchObject({ manualDecision: true, pending: false })
      expect(calls).toEqual(['layout discard'])
      expect(preferenceDirty).toBe(false)
      expect(writes).toBe(1)
      if (choice === 'continue') {
        transition.continueEditing()
        expect(transition.getSnapshot()).toMatchObject({ manualDecision: false, pending: false })
        expect(calls).toEqual(['layout discard'])
        expect(await transition.retainManualDraft()).toBe(false)
        expect(
          await transition.request('close-again', () => {
            calls.push('left')
          })
        ).toBe(false)
        expect(transition.getSnapshot().manualDecision).toBe(true)
      }
      expect(await (choice === 'discard' ? transition.discard() : transition.retainManualDraft())).toBe(true)
      expect(calls).toEqual(['layout discard', choice === 'discard' ? 'manual discard' : 'manual save', 'left'])
      expect(writes).toBe(1)
    }
  )
  it('keeps the current group mounted until registered persistence finishes', async () => {
    const save = deferred()
    const transition = createSettingsTransition()
    let current = 'profile'
    transition.register('profile.role', { dirty: () => true, flush: () => save.promise })
    const leaving = transition.request('tab:general', () => {
      current = 'general'
    })
    expect(transition.getSnapshot().pending).toBe(true)
    expect(current).toBe('profile')
    save.resolve()
    expect(await leaving).toBe(true)
    expect(current).toBe('general')
    expect(transition.getSnapshot().pending).toBe(false)
  })

  it('retains a failed draft and leave intent for retry', async () => {
    const transition = createSettingsTransition()
    let fail = true
    let draft = 'unsaved'
    let stored = ''
    let open = true
    transition.register('profile.role', {
      dirty: () => draft !== stored,
      flush: async () => {
        if (fail) throw new Error('disk full')
        stored = draft
      }
    })
    expect(
      await transition.request('close', () => {
        open = false
      })
    ).toBe(false)
    expect(open).toBe(true)
    expect(draft).toBe('unsaved')
    expect(transition.getSnapshot().error).toBeInstanceOf(Error)
    fail = false
    draft = 'unsaved'
    expect(await transition.retry()).toBe(true)
    expect(stored).toBe('unsaved')
    expect(open).toBe(false)
  })

  it('validates before saving or leaving and allows continued editing', async () => {
    const transition = createSettingsTransition()
    let flushes = 0
    let left = false
    transition.register('profile.goals', {
      dirty: () => true,
      validate: () => 'over limit',
      flush: async () => {
        flushes++
      }
    })
    expect(
      await transition.request('close', () => {
        left = true
      })
    ).toBe(false)
    expect(left).toBe(false)
    expect(flushes).toBe(0)
    transition.continueEditing()
    expect(transition.getSnapshot()).toMatchObject({ pending: false, error: null })
    expect(await transition.retry()).toBe(false)
  })

  it('coalesces repeated leave requests and commits only the most recent target', async () => {
    const save = deferred()
    const transition = createSettingsTransition()
    let flushes = 0
    const destinations: string[] = []
    transition.register('profile.role', {
      dirty: () => true,
      flush: async () => {
        flushes++
        await save.promise
      }
    })
    const first = transition.request('close', () => {
      destinations.push('close')
    })
    const duplicate = transition.request('close', () => {
      destinations.push('duplicate')
    })
    const latest = transition.request('usage', () => {
      destinations.push('usage')
    })
    expect(first).toBe(duplicate)
    expect(first).toBe(latest)
    save.resolve()
    await first
    expect(flushes).toBe(1)
    expect(destinations).toEqual(['usage'])
  })

  it('discards only after an explicit decision and does not flush the abandoned draft', async () => {
    const transition = createSettingsTransition()
    let draft = 'over limit'
    let flushes = 0
    let left = false
    transition.register('profile.role', {
      dirty: () => true,
      validate: () => 'invalid',
      flush: async () => {
        flushes++
      },
      discard: () => {
        draft = ''
      }
    })
    expect(
      await transition.request('close', () => {
        left = true
      })
    ).toBe(false)
    expect(left).toBe(false)
    expect(await transition.discard()).toBe(true)
    expect(draft).toBe('')
    expect(flushes).toBe(0)
    expect(left).toBe(true)
  })

  it('waits for all active flushes after one fails before unlocking fields', async () => {
    const saving = deferred()
    const transition = createSettingsTransition()
    transition.register('failed', {
      dirty: () => true,
      flush: async () => {
        throw new Error('fail')
      }
    })
    transition.register('slow', { dirty: () => true, flush: () => saving.promise })
    const leaving = transition.request('close', () => {})
    await Promise.resolve()
    await Promise.resolve()
    expect(transition.getSnapshot().pending).toBe(true)
    saving.resolve()
    expect(await leaving).toBe(false)
    expect(transition.getSnapshot().pending).toBe(false)
  })
})
