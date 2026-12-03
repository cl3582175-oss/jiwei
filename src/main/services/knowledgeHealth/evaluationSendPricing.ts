import type { ModelPrice } from '@shared/ai'
import { toUsd, type MoneySettings } from '@shared/money'
import type { EvaluationModelBinding } from '@shared/ragCore'
import { tokenTotal, type ContextPlanRecord } from '../ai/contextPlan'

interface EvaluationSendPriceInput {
  record: ContextPlanRecord
  binding: Pick<EvaluationModelBinding, 'profile'>
  wireOutputTokens: unknown
  tokens: number
  price: ModelPrice | null
  money: Pick<MoneySettings, 'rates'>
}

/** Pricing only: the execution/scoring owner must verify the prepared physical
 * send and its frozen binding before requesting this reservation upper bound. */
export function evaluationSendCostUpperBoundUsd(input: EvaluationSendPriceInput): number | null {
  const { price, tokens } = input
  if (
    !price ||
    !Number.isSafeInteger(tokens) ||
    tokens < 1 ||
    ![price.input, price.cachedInput ?? price.input, price.output].every((value) => Number.isFinite(value) && value >= 0)
  )
    return null
  const { record } = input,
    { output, reasoning } = record.plan.tokenLedger,
    aggregate = record.plan.inputTotal,
    inputUpper = aggregate ? (aggregate.state === 'exact' ? aggregate.tokens : null) : tokens,
    measuredTotal = aggregate
      ? aggregate.state === 'exact'
        ? aggregate.tokens + (record.budget.maxOutputTokens ?? NaN)
        : null
      : tokenTotal(record.plan.tokenLedger)
  let native = (Math.max(price.input, price.cachedInput ?? price.input, price.output) * tokens) / 1000000
  if (
    record.plan.budgetState === 'verified' &&
    record.reasoning === 'included-in-output' &&
    input.binding.profile.reasoning === 'included-in-output' &&
    reasoning.state === 'exact' &&
    reasoning.tokens === 0 &&
    output.state === 'exact' &&
    Number.isSafeInteger(output.tokens) &&
    output.tokens > 0 &&
    output.tokens === record.budget.maxOutputTokens &&
    output.tokens === input.wireOutputTokens &&
    inputUpper !== null &&
    Number.isSafeInteger(inputUpper) &&
    inputUpper >= 0 &&
    measuredTotal === tokens &&
    (!aggregate || record.plan.capabilitySource === 'provider_count')
  ) {
    // Inclusive ledger total is also an input upper bound. Do not subtract a
    // guessed output count or assume cache hits/discounts. Both quotes are safe;
    // retain the former one when it is tighter (e.g. input is most expensive).
    native = Math.min(
      native,
      (inputUpper * Math.max(price.input, price.cachedInput ?? price.input) + output.tokens * price.output) / 1000000
    )
  }
  const usd = toUsd(native, price.currency, input.money)
  return usd !== null && Number.isFinite(usd) && usd >= 0 ? usd : null
}
