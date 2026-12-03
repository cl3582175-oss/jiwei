import { createHash } from 'node:crypto'
import { v7 as uuidv7 } from 'uuid'
import { describe, expect, it } from 'vitest'
import { QueryPlanSchema, type SourceRef } from '@shared/ragCore'
import { prepareQuery, resolveQueryScope, bindQueryPlan, focusQueryPlan, queryLexicalSchedule, coverageRequirements } from '../queryPlan'

const root = (entityId: string): SourceRef => ({ vaultId: 'selected-vault', entityType: 'source', entityId })
const metadata = [
  { rootRef: root('A'), title: '甲方案' },
  { rootRef: root('B'), title: '乙方案' },
  { rootRef: root('old'), title: '旧方案' }
]
function plan(text: string, previous?: { ref: string; text: string }, domain = metadata) {
  const intent = prepareQuery({ text, previous })
  const resolution = resolveQueryScope(intent, domain)
  return { resolution, plan: bindQueryPlan(intent, resolution, { requestId: uuidv7(), scopeHash: 'a'.repeat(64) }) }
}

describe('T044 immutable request query plan', () => {
  it('rebinds a recorded supplementary cell to a new facet without executing sibling objects or fields', () => {
    const text = '截至2026年，不得承担额外费用，比较 AAA-1 和 BBB-2 的响应时间和保修期限？',
      recorded = plan(text).plan,
      current = plan(text).plan,
      target = {
        planId: recorded.id,
        cellKey: 'a'.repeat(64),
        facet: recorded.facets[0],
        objectLabel: 'bbb-2',
        objectBasis: 'explicit_identifier' as const,
        field: '响应时间'
      },
      focused = focusQueryPlan(current, target),
      selected = focused.plan.facets.find((facet) => focused.facetIds.includes(facet.id))!,
      schedule = queryLexicalSchedule(focused.plan, '', { focusFacetIds: focused.facetIds })
    expect(selected.id).not.toBe(target.facet.id)
    expect(selected).toMatchObject({ question: 'bbb-2\n响应时间', requiredFields: ['响应时间'], derivedFrom: current.facets[0].id })
    expect(focused.plan.facets.slice(0, -1)).toEqual(current.facets)
    expect(focused.plan.originalQuery).toBe(text)
    expect(focused.plan.constraints).toEqual(current.constraints)
    expect(schedule.jobs.every((job) => job.query === selected.question && job.facetIds.every((id) => id === selected.id))).toBe(true)
    expect(() => focusQueryPlan(current, { ...target, field: 'invented field' })).toThrow('SUPPLEMENT_CELL_OUTSIDE_QUERY_PLAN')
    expect(() => focusQueryPlan(current, { ...target, facet: { ...target.facet, sourceSpan: { start: 1, end: text.length } } })).toThrow(
      'SUPPLEMENT_QUERY_PLAN_CHANGED'
    )
  })

  it('keeps an unstructured subject while narrowing only its requested field hint', () => {
    const text = '机器人采用何种流程并满足哪些条件？',
      recorded = plan(text).plan,
      current = plan(text).plan,
      focused = focusQueryPlan(current, {
        planId: recorded.id,
        cellKey: 'a'.repeat(64),
        facet: recorded.facets[0],
        objectLabel: text,
        objectBasis: 'query_facet',
        field: '流程'
      }),
      facet = focused.plan.facets.find((facet) => focused.facetIds.includes(facet.id))!
    expect(facet.question).toContain('机器人')
    expect(facet.question).toContain('流程')
    expect(facet.question).not.toContain('条件')
    expect(facet.requiredFields).toEqual(['流程'])
    expect(focused.plan.facets[0].question).toBe(text)
    expect(coverageRequirements(focused.plan).find((requirement) => requirement.id === facet.id)?.literalFieldWitness).toBe(false)
    const target = {
      planId: focused.plan.id,
      cellKey: 'a'.repeat(64),
      facet,
      parentFacet: focused.plan.facets[0],
      objectLabel: facet.question,
      objectBasis: 'query_facet' as const,
      field: '流程'
    }
    expect(() => focusQueryPlan(plan(text).plan, { ...target, facet: { ...facet, question: 'unrelated historical question' } })).toThrow(
      'SUPPLEMENT_QUERY_PLAN_CHANGED'
    )
  })

  it('derives separate explicit stage queries without dropping the parent scope, negation or time', () => {
    const text = '🙂仅查《甲方案》；2024年生效且不得承担额外费用的设备，分别在验收和保修阶段满足哪些要求？',
      ref = uuidv7(),
      intent = prepareQuery({ text, ref }),
      resolution = resolveQueryScope(intent, metadata),
      query = bindQueryPlan(intent, resolution, { requestId: uuidv7(), scopeHash: 'a'.repeat(64) }),
      parent = query.facets.find((facet) => facet.question.includes('分别在') && !facet.derivedFrom)!,
      children = query.facets.filter((facet) => facet.derivedFrom === parent.id && !facet.focus)
    expect(children).toHaveLength(2)
    expect(children.map((facet) => [...text].slice(facet.sourceSpan.start, facet.sourceSpan.end).join(''))).toEqual(['验收', '保修'])
    expect(children.map((facet) => facet.requiredFields)).toEqual([['验收'], ['保修']])
    for (const [index, child] of children.entries()) {
      expect(child.sourceQueryRef).toBe(ref)
      expect(child.sourceQuery).toBe('current')
      expect(child.question).toContain('设备')
      expect(child.question).not.toContain(index === 0 ? '保修' : '验收')
      expect(coverageRequirements(query).find((requirement) => requirement.id === child.id)).toMatchObject({
        literalFieldWitness: false,
        semanticConditions: expect.arrayContaining(['negated_fact', 'time'])
      })
      const schedule = queryLexicalSchedule(query, '', { focusFacetIds: [child.id] })
      expect(schedule.jobs[0]).toMatchObject({ query: child.question, facetIds: [child.id] })
      expect(schedule.jobs[0].focus).toBeUndefined()
    }
    expect(query.facets.find((facet) => facet.id === parent.id)).toEqual(parent)
    expect(query.originalQuery).toBe(text)
    expect(query.constraints).toEqual(resolution.constraints)
    expect(query.effectiveScopeHash).toBe('a'.repeat(64))
    expect(resolution.roots).toEqual([root('A')])
  })

  it('derives each explicitly linked lifecycle clause from its own original span', () => {
    const text = '生产线，保修从交付验收起算、更换故障部件到期满前保养怎样衔接？',
      { plan: query } = plan(text),
      parent = query.facets.find((facet) => !facet.derivedFrom)!,
      children = query.facets.filter((facet) => facet.derivedFrom === parent.id && !facet.focus)
    expect(children.map((facet) => [...text].slice(facet.sourceSpan.start, facet.sourceSpan.end).join(''))).toEqual([
      '保修从交付验收起算',
      '更换故障部件',
      '期满前保养'
    ])
    expect(children.every((facet) => facet.question.includes('生产线'))).toBe(true)
    expect(children[1].question).not.toContain('期满前保养')
    expect(query.facets.find((facet) => facet.id === parent.id)?.question).toBe(text)
  })

  it('does not take a source-scope 从 as the start of a lifecycle chain', () => {
    const text = '仅从《甲方案》读取，机器人，保修从交付验收起算、更换故障部件到期满前保养如何衔接？',
      { resolution, plan: query } = plan(text),
      children = query.facets.filter((facet) => facet.derivedFrom && !facet.focus)
    expect(children.map((facet) => [...text].slice(facet.sourceSpan.start, facet.sourceSpan.end).join(''))).toEqual([
      '保修从交付验收起算',
      '更换故障部件',
      '期满前保养'
    ])
    expect(children.every((facet) => facet.question.includes('机器人'))).toBe(true)
    expect(resolution.roots).toEqual([root('A')])
  })

  it('keeps an explicitly supplied stage suffix rather than replacing it with the final suffix', () => {
    const { plan: query } = plan('设备，分别在验收阶段和保修期间满足哪些要求？'),
      children = query.facets.filter((facet) => facet.derivedFrom && !facet.focus)
    expect(children.map((facet) => facet.question)).toEqual(['设备\n验收阶段满足哪些要求？', '设备\n保修期间满足哪些要求？'])
  })

  it('retains the shared requested property when directing a query to each stage', () => {
    const { plan: query } = plan('机器人，如何分别在验收和维护阶段约束设备安全性？'),
      children = query.facets.filter((facet) => facet.derivedFrom && !facet.focus)
    expect(children).toHaveLength(2)
    expect(children.every((facet) => facet.question.includes('约束设备安全性'))).toBe(true)
  })

  it('retains a shared time condition when deriving separately searchable questions', () => {
    const text = '仅查《甲方案》；终端与控制器需要联动。交付验收后，终端多久重试，控制器如何确认？',
      { resolution, plan: query } = plan(text),
      parent = query.facets.find((facet) => !facet.derivedFrom && facet.question.startsWith('交付验收后'))!,
      children = query.facets.filter((facet) => facet.derivedFrom === parent.id)
    expect(children.map((facet) => [...text].slice(facet.sourceSpan.start, facet.sourceSpan.end).join(''))).toEqual([
      '终端多久重试',
      '控制器如何确认？'
    ])
    expect(children.map((facet) => facet.question)).toEqual(['交付验收后\n终端多久重试', '交付验收后\n控制器如何确认？'])
    expect(query.originalQuery).toBe(text)
    expect(resolution.roots).toEqual([root('A')])
  })

  it.each(['有哪些阶段性要求？', '的规则与上一阶段如何衔接？'])(
    'does not mistake later stage wording in the requested property for a list item: %s',
    (tail) => {
      const text = `设备分别在验收和保修阶段${tail}`,
        { plan: query } = plan(text),
        children = query.facets.filter((facet) => facet.derivedFrom && !facet.focus)
      expect(children.map((facet) => [...text].slice(facet.sourceSpan.start, facet.sourceSpan.end).join(''))).toEqual(['验收', '保修'])
      expect(children.map((facet) => facet.question)).toEqual([`设备\n验收阶段${tail}`, `设备\n保修阶段${tail}`])
    }
  )

  it('keeps all members of an explicitly repeated three-stage list', () => {
    const { plan: query } = plan('设备分别在验收阶段、维护阶段和保修期间满足哪些要求？'),
      children = query.facets.filter((facet) => facet.derivedFrom && !facet.focus)
    expect(children.map((facet) => facet.question)).toEqual([
      '设备\n验收阶段满足哪些要求？',
      '设备\n维护阶段满足哪些要求？',
      '设备\n保修期间满足哪些要求？'
    ])
  })

  it('does not let a declined comparison suppress a later explicit stage request', () => {
    const { plan: query } = plan('不要比较尺寸与费用，但请说明设备分别在验收和保修阶段的要求。'),
      children = query.facets.filter((facet) => facet.derivedFrom && !facet.focus)
    expect(children.map((facet) => facet.requiredFields)).toEqual([['验收'], ['保修']])
  })

  it('keeps derived previous-turn spans and refs on the previous source text', () => {
    const previous = { ref: uuidv7(), text: '仅查《甲方案》；🧭设备，分别在验收和保修阶段满足哪些要求？' },
      { resolution, plan: query } = plan('那保养呢？', previous),
      children = query.facets.filter((facet) => facet.derivedFrom && !facet.focus)
    expect(query.relation).toBe('followup')
    expect(children.map((facet) => [...previous.text].slice(facet.sourceSpan.start, facet.sourceSpan.end).join(''))).toEqual([
      '验收',
      '保修'
    ])
    expect(children.every((facet) => facet.sourceQuery === 'previous' && facet.sourceQueryRef === previous.ref)).toBe(true)
    expect(resolution.roots).toEqual([root('A')])
  })

  it('keeps explicit field-list subqueries semantic even with an exact identifier', () => {
    const text = 'AAA-1 的尺寸、维护周期和响应时限？',
      { plan: query } = plan(text),
      parent = query.facets.find((facet) => !facet.derivedFrom)!,
      children = query.facets.filter((facet) => facet.derivedFrom === parent.id && !facet.focus)
    expect(children.map((facet) => facet.requiredFields)).toEqual([['尺寸'], ['维护周期'], ['响应时限']])
    for (const child of children) {
      expect(child.question).toContain('AAA-1')
      expect(child.question).toContain(child.requiredFields[0])
      expect(coverageRequirements(query).find((requirement) => requirement.id === child.id)?.literalFieldWitness).toBe(false)
    }
    expect(query.identifiers.map((identifier) => identifier.original)).toContain('AAA-1')
  })

  it.each([
    ['QZ-24 的角速度、光学增益和采样频谱是多少？', ['角速度', '光学增益', '采样频谱']],
    ['What is the angular velocity and optical gain of QZ-24?', ['angular velocity', 'optical gain']]
  ])('takes field phrases from the original question %s', (text, expected) => {
    const { plan: query } = plan(text)
    expect(query.facets[0].requiredFields).toEqual(expected)
    expect(
      query.facets
        .filter((facet) => facet.derivedFrom && !facet.focus)
        .map(({ sourceSpan }) => [...text].slice(sourceSpan.start, sourceSpan.end).join(''))
    ).toEqual(expected)
  })

  it('does not hide a real request after a completed multi-backtick code span', () => {
    const { plan: query } = plan('请解释 ``带有`符号的内容``，再提供设备的尺寸与费用。'),
      children = query.facets.filter((facet) => facet.derivedFrom && !facet.focus)
    expect(children.map((facet) => facet.requiredFields)).toEqual([['尺寸'], ['费用']])
  })

  it('keeps a requested negative fact distinct from an instruction declining the lookup', () => {
    const { plan: query } = plan('《甲方案》中不得分别增加尺寸与费用的条件是什么？'),
      children = query.facets.filter((facet) => facet.derivedFrom && !facet.focus)
    expect(children.map((facet) => facet.requiredFields)).toEqual([['尺寸'], ['费用']])
    expect(
      children.every((facet) =>
        coverageRequirements(query)
          .find((requirement) => requirement.id === facet.id)
          ?.semanticConditions.includes('negated_fact')
      )
    ).toBe(true)
  })

  it.each(['> ~~~text\n> 尺寸、费用和数量\n> ~~~', '- ~~~text\n  尺寸、费用和数量\n  ~~~'])(
    'keeps the original scoped request without hints for an ambiguous container fence: %s',
    (code) => {
      const text = `仅查《甲方案》；请解释代码：\n${code}`,
        { resolution, plan: query } = plan(text)
      expect(query.facets.filter((facet) => facet.derivedFrom && !facet.focus)).toEqual([])
      expect(query.originalQuery).toBe(text)
      expect(
        query.facets
          .filter((facet) => !facet.derivedFrom)
          .map((facet) => facet.question)
          .join('')
      ).toBe(text)
      expect(resolution.roots).toEqual([root('A')])
    }
  )

  it.each([
    '保修期限是多少？',
    '函数的返回值是什么？',
    '代码示例 "尺寸、费用和数量" 的返回值是什么？',
    '请解释「尺寸、费用和数量」这一个原文字段。',
    '请解释「尺寸、费用和数量这一个原文字段。',
    '请解释『尺寸、费用和数量』这一个原文字段。',
    '请查`尺寸、费用和数量`这一个原文字段。',
    '请查``尺寸、费用和数量``这一个原文字段。',
    '~~~text\n尺寸、费用和数量\n~~~\n请解释这段代码。',
    '请解释代码：\n~~~text\nmarker = "~~~"\n尺寸、费用和数量\n~~~',
    '请解释代码：\n~~~text\ns = "\n~~~\n请解释"尺寸与费用"这一个原文字段。',
    '请解释代码：\n````text\n```\n尺寸、费用和数量\n```\n````',
    '请解释代码：\n    尺寸、费用和数量',
    '《尺寸、费用和数量》的版本是什么？',
    '不要比较尺寸与费用，只查《甲方案》的金额。',
    '设备的尺寸与费用不要分别列出，只说明维护周期。',
    '设备分别在验收和保修阶段不要分别列出，只说明维护周期。',
    '不要说明设备从安装、调试到验收如何衔接，只查询维护周期。',
    '“交付验收后”，终端多久重试，控制器如何确认？',
    '不要说明交付验收后，终端多久重试，控制器如何确认？'
  ])('does not invent coordinated requests from overlapping labels, code, quotes or a denied request: %s', (text) => {
    expect(plan(text).plan.facets.filter((facet) => facet.derivedFrom && !facet.focus)).toEqual([])
  })

  it('T050 the first focused-source window executes even when its text equals the original query', () => {
    const { plan: query } = plan('《甲方案》的尺寸？')
    const facet = query.facets.find((facet) => facet.focus === '甲方案')!
    expect(facet.question).toBe(query.queryVariants[0].query)
    expect(
      queryLexicalSchedule(query).jobs.some((job) => job.window === 0 && job.focus === facet.focus && job.facetIds.includes(facet.id))
    ).toBe(true)
  })
  it('T050 only schedules supplemental facets and never labels a different facet as searched', () => {
    const { plan: query } = plan('AAA-1的响应时间；BBB-2的响应时间；CCC-3的响应时间')
    const focus = query.facets.slice(1, 3).map((facet) => facet.id)
    const schedule = queryLexicalSchedule(query, 'outside supplemental text', { focusFacetIds: focus })
    for (const job of schedule.jobs) {
      expect(job.query).not.toContain('AAA-1')
      expect(job.query).not.toContain('outside supplemental text')
      expect(job.facetIds).toEqual(query.facets.filter((facet) => facet.question === job.query).map((facet) => facet.id))
    }
    expect(new Set(schedule.jobs.flatMap((job) => job.facetIds))).toEqual(new Set(focus))
    expect(() => queryLexicalSchedule(query, '', { focusFacetIds: [uuidv7()] })).toThrow('SUPPLEMENT_FACET_OUTSIDE_QUERY_PLAN')
  })
  it('keeps the exact long original, a codepoint tail exclusion span and unknown budgets', () => {
    const text = '  🧭' + '背景说明'.repeat(900) + '；排除《旧方案》，比较《甲方案》和《乙方案》的尺寸与维护周期？  '
    const result = plan(text)
    expect(QueryPlanSchema.parse(result.plan)).toEqual(result.plan)
    expect(result.plan.originalQuery).toBe(text)
    expect(result.plan.originalQueryHash).toBe(createHash('sha256').update(text).digest('hex'))
    const exclusion = result.plan.constraints.find((constraint) => constraint.type === 'excluded_scope')!
    expect(exclusion).toMatchObject({ value: '旧方案', sourceQuery: 'current', basis: 'explicit_user' })
    expect([...text].slice(exclusion.sourceSpan!.start, exclusion.sourceSpan!.end).join('')).toBe('《旧方案》')
    expect(result.resolution.roots.map((r) => r.entityId)).toEqual(['A', 'B'])
    expect(result.plan.budget).toMatchObject({ maxTokens: null, maxCost: null, currency: null })
    expect(() => result.plan.constraints.push(exclusion)).toThrow()
    expect(() => {
      result.plan.originalQuery = 'changed'
    }).toThrow()
  })

  it('retains both requested objects and fields regardless of mention order', () => {
    for (const text of ['比较《甲方案》和《乙方案》的尺寸与维护周期。', '比较《乙方案》和《甲方案》的尺寸与维护周期。']) {
      const { plan: query } = plan(text)
      expect(query.entities.flatMap((entity) => entity.candidates.map((r) => r.entityId)).sort()).toEqual(['A', 'B'])
      expect(query.facets.flatMap((facet) => facet.requiredFields)).toEqual(expect.arrayContaining(['尺寸', '维护周期']))
      expect(query.facets.some((facet) => facet.question.includes('甲方案'))).toBe(true)
      expect(query.facets.some((facet) => facet.question.includes('乙方案'))).toBe(true)
    }
  })

  it('distinguishes a negated fact from a source exclusion', () => {
    const result = plan('《甲方案》中不需要审批的条件是什么？')
    expect(result.resolution.narrowed).toBe(false)
    expect(result.resolution.roots).toHaveLength(3)
    expect(result.plan.constraints.some((c) => c.type === 'negated_fact')).toBe(true)
    expect(result.plan.constraints.some((c) => c.type === 'excluded_scope')).toBe(false)
  })

  it('gives a single named source a focused content query without making it a read grant', () => {
    const text = '甲方案.ts 的 renderRows 遇到 offset >= 256 时返回什么？',
      result = plan(text)
    expect(result.resolution.narrowed).toBe(false)
    expect(result.resolution.roots).toHaveLength(3)
    expect(result.plan.facets.find((facet) => facet.focus === '甲方案')).toMatchObject({ question: text, sourceQuery: 'current' })
    const denied = plan(text, undefined, metadata.slice(1))
    expect(denied.plan.facets.some((facet) => facet.focus === '甲方案')).toBe(false)
    expect(plan('排除《甲方案》，请查返回值。').plan.facets.some((facet) => facet.focus === '甲方案')).toBe(false)
  })

  it.each(['排除《甲方案》、《旧方案》，请查尺寸。', '排除甲方案和旧方案，请查尺寸。'])('applies a complete exclusion list: %s', (text) => {
    expect(plan(text).resolution.roots.map((r) => r.entityId)).toEqual(['B'])
  })
  it.each(['不要排除《甲方案》。', '不只查《甲方案》。'])('does not invert a negated scope directive: %s', (text) => {
    expect(plan(text).resolution.narrowed).toBe(false)
    expect(plan(text).resolution.roots).toHaveLength(3)
  })
  it.each(['只根据《甲方案》回答。', '仅限于《甲方案》。', '不看《旧方案》。', 'only use "甲方案".'])(
    'retains explicit source scope wording: %s',
    (text) => {
      const roots = plan(text).resolution.roots.map((r) => r.entityId)
      expect(roots).toEqual(text.startsWith('不看') ? ['A', 'B'] : ['A'])
    }
  )

  it('inherits only an actual followup and labels inherited constraint provenance', () => {
    const previous = { ref: uuidv7(), text: '甲'.repeat(220) + '；只查《甲方案》；排除《旧方案》。' }
    const followup = plan('维护周期呢？', previous)
    expect(followup.plan.previousQueryRef).toBe(previous.ref)
    expect(followup.plan.relation).toBe('followup')
    expect(followup.plan.constraints.find((c) => c.type === 'excluded_scope')).toMatchObject({ sourceQuery: 'previous' })
    expect(followup.resolution.roots.map((r) => r.entityId)).toEqual(['A'])
    const independent = plan('北京天气？', previous)
    expect(independent.plan.relation).toBe('independent')
    expect(independent.plan.constraints.some((c) => c.sourceQuery === 'previous')).toBe(false)
    expect(independent.resolution.roots).toHaveLength(3)
  })

  it('retains root constraints through more than one actual followup', () => {
    const first = { ref: uuidv7(), text: '只查《甲方案》；排除《旧方案》。' },
      second = { ref: uuidv7(), text: '维护周期呢？' },
      intent = prepareQuery({ text: '那响应时限呢？', previous: second, ancestors: [first] }),
      resolution = resolveQueryScope(intent, metadata),
      query = bindQueryPlan(intent, resolution, { requestId: uuidv7(), scopeHash: 'b'.repeat(64) })
    expect(resolution.roots.map((r) => r.entityId)).toEqual(['A'])
    expect(query.constraints.find((c) => c.type === 'excluded_scope')).toMatchObject({ sourceQuery: 'previous', sourceQueryRef: first.ref })
    expect(query.previousQueryRef).toBe(second.ref)
    expect(query.inheritedQueries.map((q) => q.ref)).toEqual([first.ref])
    expect(query.identifiers.map((identifier) => identifier.original)).toContain('甲方案')
  })

  it('keeps same-name versions ambiguous and does not certify factual applicability from dates', () => {
    const domain = [
      { rootRef: root('v1'), title: '同名协议' },
      { rootRef: root('v2'), title: '同名协议' }
    ]
    const result = plan('仅查《同名协议》，2020年生效时的责任条件是什么？', undefined, domain)
    expect(result.plan.entities[0]).toMatchObject({ resolution: 'ambiguous', factualApplicability: 'unknown' })
    expect(result.resolution.roots.map((r) => r.entityId)).toEqual(['v1', 'v2'])
    expect(result.plan.temporalMeaning).toBe('effective_at')
    expect(result.plan.reasonCodes).toContain('FACT_APPLICABILITY_REQUIRES_EVIDENCE')
    expect(result.plan.reasonCodes).toContain('QUERY_ENTITY_AMBIGUOUS')
  })
  it('does not mistake a duration, price or identifier for a factual year', () => {
    expect(plan('连续运行2000小时，价格2020元，编号TC2021A的验收条件是什么？').plan.temporalMeaning).toBe('not_applicable')
  })

  it('cannot resolve a named scope from any metadata outside the selected domain', () => {
    const result = plan('只查《乙方案》的金额。', undefined, metadata.slice(0, 1))
    expect(result.resolution.roots).toEqual([])
    expect(result.plan.entities[0].resolution).toBe('unresolved')
    expect(result.plan.reasonCodes).toContain('QUERY_SCOPE_UNRESOLVED')
  })
  it('keeps same-ID notes and sources distinct when the user names a typed ID', () => {
    const sourceRef = root('same'),
      noteRef: SourceRef = { ...sourceRef, entityType: 'note' }
    const result = plan('只查 noteId=same 的金额。', undefined, [
      { rootRef: sourceRef, title: 'source' },
      { rootRef: noteRef, title: 'note' }
    ])
    expect(result.resolution.roots).toEqual([noteRef])
  })

  it('makes lexical work beyond the budget explicit and retains tail terms', () => {
    const { plan: query } = plan(Array.from({ length: 1400 }, (_, i) => `topic${i}`).join(' ') + '；尾部唯一约束')
    const schedule = queryLexicalSchedule(query)
    expect(schedule.jobs.length).toBeLessThanOrEqual(schedule.limit)
    expect(schedule.unhandledFacetIds.length).toBeGreaterThan(0)
    expect(query.facets.some((facet) => facet.question.includes('尾部唯一约束'))).toBe(true)
    expect(schedule.jobs.some((job) => job.query.includes('尾部唯一约束'))).toBe(true)
  })

  it('adds model rewrites only after the original and scoped lexical jobs', () => {
    const text = '截至2026年，只查《甲方案》的 AAA-1 保修期限，并排除《旧方案》。',
      { plan: original, resolution } = plan(text),
      rewrite = 'AAA-1 售后服务保障周期',
      variants = QueryPlanSchema.parse({
        ...original,
        queryVariants: [
          ...original.queryVariants,
          { kind: 'rewrite', query: rewrite, trust: 'retrieval_only' },
          { kind: 'rewrite', query: text, trust: 'retrieval_only' },
          { kind: 'hyde', query: '未经证实的假设答案', trust: 'retrieval_only' }
        ]
      }),
      base = queryLexicalSchedule(original, 'context terms'),
      expanded = queryLexicalSchedule(variants, 'context terms')

    expect(resolution.roots).toEqual([root('A')])
    expect(expanded.jobs).toEqual([...base.jobs, { query: rewrite, window: 0, includeExact: false, facetIds: [] }])
    const focus = [original.facets[0].id]
    expect(queryLexicalSchedule(variants, '', { focusFacetIds: focus })).toEqual(
      queryLexicalSchedule(original, '', { focusFacetIds: focus })
    )
  })
})
