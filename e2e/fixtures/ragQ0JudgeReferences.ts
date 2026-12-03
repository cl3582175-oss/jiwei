import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Q0Payload, Q0Question } from './ragQ0'
import type { Q0JudgeCitation, Q0JudgeReference } from './ragQ0Judge'

interface Original {
  referenceSha256: string
  body?: string
  pages: { text: string }[]
}
export type Q0JudgeCorpus = ReadonlyMap<string, Original>

/** Capture verified frozen bytes once before a run. No product chunks or judge
 * verdicts are used as reference truth, and no original is rewritten. */
export function readQ0JudgeCorpus(payload: Pick<Q0Payload, 'sources' | 'questions'>): Q0JudgeCorpus {
  const corpus = new Map<string, Original>()
  for (const source of payload.sources) {
    const raw = readFileSync(source.referencePath)
    const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
    if (hash(raw) !== source.referenceSha256 || hash(readFileSync(source.path)) !== source.sha256)
      throw new Error('Q0_JUDGE_ORIGINAL_CHANGED:' + source.id)
    const ref = JSON.parse(raw.toString('utf8')) as { body?: unknown; pages?: { text?: unknown }[] }
    corpus.set(source.id, {
      referenceSha256: source.referenceSha256,
      body: typeof ref.body === 'string' ? ref.body : undefined,
      pages: Array.isArray(ref.pages) ? ref.pages.map((page) => ({ text: typeof page.text === 'string' ? page.text : '' })) : []
    })
  }
  for (const question of payload.questions)
    for (const atom of question.goldAtoms)
      for (const locator of atom.locators) {
        const source = payload.sources.find((s) => s.id === locator.sourceId)
        const ref = corpus.get(locator.sourceId)
        const text =
          locator.field === 'pages.text' && locator.page
            ? ref?.pages[locator.page - 1]?.text
            : locator.field === 'body'
              ? ref?.body
              : undefined
        if (
          !source ||
          !atom.sourceIds.includes(source.id) ||
          locator.rawPath !== source.referencePath ||
          locator.rawSha256 !== source.referenceSha256 ||
          typeof text !== 'string' ||
          [...text].slice(locator.start, locator.end).join('') !== atom.quote
        )
          throw new Error('Q0_JUDGE_GOLD_CHANGED:' + atom.id)
      }
  return corpus
}

/** Gold originals always have priority and are not cut to fit. Supplemental
 * citation context is bounded; exact original spans retain explicit coverage. */
export function q0JudgeReferences(
  question: Q0Question,
  citations: Q0JudgeCitation[],
  bindings: Record<string, string>,
  corpus: Q0JudgeCorpus
): Q0JudgeReference[] {
  const goldIds = new Set(question.goldAtoms.flatMap((a) => a.sourceIds))
  const supplemental = Object.keys(bindings).filter(
    (id) => !goldIds.has(id) && citations.some((c) => c.parentType === 'source' && c.parentId === bindings[id])
  )
  const refs: Q0JudgeReference[] = []
  let chars = 0
  const add = (
    sourceId: string,
    text: string,
    coverage: Q0JudgeReference['coverage'],
    position: { page?: number; start?: number; end?: number }
  ) => {
    if (!text) return
    refs.push({
      id: `ref-${refs.length + 1}`,
      sourceId,
      text,
      coverage,
      ...position,
      referenceSha256: corpus.get(sourceId)!.referenceSha256
    })
    chars += text.length
  }
  for (const id of [...goldIds].sort().concat(supplemental.sort())) {
    const ref = corpus.get(id)
    if (!ref) throw new Error('Q0_JUDGE_REFERENCE_NOT_FROZEN:' + id)
    const actualCitations = citations.filter((c) => c.parentType === 'source' && c.parentId === bindings[id])
    if (ref.body !== undefined) {
      if (goldIds.has(id) || chars + ref.body.length <= 110_000) {
        add(id, ref.body, 'full_body', { start: 0, end: [...ref.body].length })
      } else {
        const spans: [number, number][] = []
        for (const citation of actualCitations) {
          // A successful verbatim anchor is required. Never manufacture a
          // source position from a preview that the original does not contain.
          const probes = [citation.snippet, ...citation.snippet.split('\n')].map((s) => s.trim()).filter((s) => s.length >= 12)
          for (const probe of probes) {
            const at = ref.body.indexOf(probe)
            if (at < 0) continue
            const start = [...ref.body.slice(0, at)].length,
              end = start + [...probe].length
            spans.push([Math.max(0, start - 1400), Math.min([...ref.body].length, end + 1400)])
            break
          }
        }
        const merged: [number, number][] = []
        for (const span of spans.sort((a, b) => a[0] - b[0])) {
          const last = merged.at(-1)
          if (last && span[0] <= last[1]) last[1] = Math.max(last[1], span[1])
          else merged.push([...span])
        }
        const text = [...ref.body]
        for (const [start, end] of merged) add(id, text.slice(start, end).join(''), 'excerpt', { start, end })
      }
    } else {
      const pages = new Set(question.goldAtoms.flatMap((a) => a.locators.filter((l) => l.sourceId === id && l.page).map((l) => l.page!)))
      for (const citation of actualCitations) {
        for (const match of (citation.locator ?? '').matchAll(/page=(\d+)/g)) pages.add(Number(match[1]))
        if (citation.snippet.trim().length >= 20)
          ref.pages.forEach((page, i) => {
            if (page.text.includes(citation.snippet.trim())) pages.add(i + 1)
          })
      }
      for (const page of [...pages].sort((a, b) => a - b)) {
        if (!ref.pages[page - 1]) throw new Error('Q0_JUDGE_REFERENCE_PAGE_MISSING')
        add(id, ref.pages[page - 1].text, 'page', { page })
      }
    }
  }
  for (const atom of question.goldAtoms)
    if (!refs.some((ref) => atom.sourceIds.includes(ref.sourceId) && ref.text.includes(atom.quote)))
      throw new Error('Q0_JUDGE_GOLD_NOT_INCLUDED:' + atom.id)
  return refs
}
