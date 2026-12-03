import { describe, expect, it, vi } from 'vitest'
import { createModelRequest } from './request'
import { reviewAnswerSupport } from './answerSupport'

vi.mock('./request', () => ({ createModelRequest: vi.fn() }))

const excerpts = [
  { citationNo: 1, text: 'The waiting period is sixteen days.' },
  { citationNo: 2, text: 'The shift lead logs the waiting period.' }
]

function stubReviewer(verdicts: string[]) {
  const generate = vi.fn().mockResolvedValue({
    finishReason: 'stop',
    text: JSON.stringify({ sentences: verdicts.map((verdict, index) => ({ id: index + 1, verdict })) })
  })
  vi.mocked(createModelRequest, { partial: true }).mockReturnValue({ generate })
}

function review(answer: string) {
  return reviewAnswerSupport({
    answer,
    excerpts,
    providerId: 'fixture-provider',
    model: 'fixture-model',
    signal: new AbortController().signal,
    guard: () => undefined
  })
}

function lastReviewInput() {
  const prompt = vi.mocked(createModelRequest).mock.lastCall?.[0]?.prompt
  if (typeof prompt !== 'string') throw new Error('Expected the wrapped reviewer input')
  return JSON.parse(prompt.split('\n')[1])
}

describe('optional sentence review', () => {
  it.each([
    ['The waiting period is sixteen days. [2]', 'It is called acclimation.'],
    ['等待期是十六天。［2］', '这个过程叫适应。']
  ])('binds a trailing citation to the claim before it (%s)', async (first, second) => {
    stubReviewer(['unsupported', 'not_applicable'])
    await expect(review(`${first} ${second}`)).resolves.toMatchObject({ state: 'unsupported' })
    expect(lastReviewInput().sentences).toEqual([
      { id: 1, text: first, excerptNos: [2] },
      { id: 2, text: second, excerptNos: [1, 2] }
    ])
  })

  it.each([
    ['The waiting period is sixteen days [2];', 'the shift lead logs the waiting period [1].'],
    ['等待期是十六天［2］；', '负责人会记录等待期［1］。'],
    ['The waiting period is sixteen days; [2]', 'the shift lead logs the waiting period [1].']
  ])('reviews separately cited clauses with their own excerpts (%s)', async (first, second) => {
    stubReviewer(['unsupported', 'unsupported'])
    await expect(review(`${first} ${second}`)).resolves.toMatchObject({ state: 'unsupported' })
    expect(lastReviewInput().sentences).toEqual([
      { id: 1, text: first, excerptNos: [2] },
      { id: 2, text: second, excerptNos: [1] }
    ])
  })

  it('keeps shared trailing citations and skips fenced code', async () => {
    stubReviewer(['supported'])
    const text = 'The waiting period is sixteen days; the shift lead logs it [1][2].'
    await expect(review(text + '\n\n```txt\n[2]; [99]\n```')).resolves.toMatchObject({ state: 'supported' })
    expect(lastReviewInput().sentences).toEqual([{ id: 1, text, excerptNos: [1, 2] }])
  })

  it('does not send an unrelated accepted excerpt for a cited claim', async () => {
    stubReviewer(['unsupported'])
    await expect(review('The waiting period is sixteen days [2].')).resolves.toMatchObject({ state: 'unsupported' })
    expect(lastReviewInput().excerpts).toEqual([{ citationNos: [2], text: excerpts[1].text }])
  })

  it('does not accept a support verdict for a reference with no accepted excerpt', async () => {
    stubReviewer(['supported'])
    await expect(review('The waiting period is sixteen days [99].')).resolves.toBeUndefined()
    expect(lastReviewInput().excerpts).toEqual([])
  })
})
