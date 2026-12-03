import { expect, it } from 'vitest'
import { selectedAnswerUiMode, promptCatalog, uiModeFor } from '../promptCatalog'
import { UI_DEFAULTS } from '../settings'
import { UI_TYPES } from '../catalog'

it.each(['normal', 'rich'] as const)('组件提示 %s 保持字节稳定并满足预算', (mode) => {
  for (const zh of [true, false]) expect(promptCatalog(mode, zh, false)).toBe(promptCatalog(mode, zh, false))
  expect(promptCatalog(mode, true, false).length / 1.6).toBeLessThanOrEqual(mode === 'normal' ? 1800 : 2600)
  for (const item of UI_TYPES) expect(promptCatalog(mode, true, false)).toContain(`- ${item.type}：`)
})
it('本地模型目录只有四种，off 不增加任何提示', () => {
  expect(promptCatalog('off', true, false)).toBe('')
  const prompt = promptCatalog('normal', true, true)
  expect([...prompt.matchAll(/^- ([a-z]+)：/gm)].map((m) => m[1])).toEqual(['table', 'list', 'choice', 'chart'])
})
it.each([
  ['feynman', 'custom', { ...UI_DEFAULTS }, 'off'],
  ['reflection', 'custom', { ...UI_DEFAULTS }, 'off'],
  ['chat', 'custom', { ...UI_DEFAULTS, density: 'off' }, 'off'],
  ['chat', 'ollama', { ...UI_DEFAULTS }, 'off'],
  ['chat', 'ollama', { ...UI_DEFAULTS, localModels: 'normal' }, 'normal'],
  ['inline', 'ollama', { ...UI_DEFAULTS, localModels: 'normal', inline: false }, 'off'],
  ['chat', 'custom', { ...UI_DEFAULTS, density: 'rich' }, 'rich']
])('uiMode 规则 %s %s', (kind, provider, settings, expected) => {
  expect(uiModeFor(kind as 'chat', provider as 'custom', settings as typeof UI_DEFAULTS)).toBe(expected)
})

it('keeps selected-source factual answers focused while preserving requested interactive work and user preferences', () => {
  for (const question of [
    '按维修记录，哪一天更换了阀门？由谁复检？',
    'Which valve was replaced and who checked it?',
    '表格里备件 B2 的数量是多少？',
    'What quantity is recorded in the maintenance table?',
    'Which checklist did the inspector sign?'
  ])
    expect(selectedAnswerUiMode('normal', true, question)).toBe('off')
  for (const question of [
    '按维修记录，哪天换了阀门？请把检修经过画成时间线。',
    'Which valves failed? Make an interactive comparison table.',
    'Which valves failed? Answer as a table.',
    '哪些阀门坏了？请用表格列出。',
    'How should I study for the maintenance exam?',
    '我应该如何安排这门课的学习时间？',
    'Can you draft a quiz about the valves?',
    '请给这份材料出一套练习题，看看我掌握了哪些内容。',
    '请写一份邮件。'
  ])
    expect(selectedAnswerUiMode('normal', true, question)).toBe('normal')
  expect(selectedAnswerUiMode('normal', false, '谁检查了阀门？')).toBe('normal')
  expect(selectedAnswerUiMode('rich', true, '谁检查了阀门？')).toBe('rich')
  expect(selectedAnswerUiMode('off', true, 'Draw a chart.')).toBe('off')
})
