import { useTranslation } from 'react-i18next'
import { normalizeEffort, resolveModelPolicy, type Effort } from '@shared/ai'
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select'
import { useProviders } from '@/lib/queries'
import type { ModelChoice } from '../ai/ModelPicker'

/** A frozen target needs an explicit level supported by the selected endpoint. */
export function useEvaluationEffort(target: ModelChoice, requested: Effort, active = true) {
  const providers = useProviders(active && !!target.providerId && !!target.model)
  const provider = active && providers.data?.find((row) => row.id === target.providerId && row.enabled)
  const policy = provider ? resolveModelPolicy(provider, target.model) : null
  return { policy, effort: policy ? normalizeEffort(policy, requested) : null }
}

export function EvaluationEffortSelect({
  id,
  selection,
  onChange
}: {
  id: string
  selection: ReturnType<typeof useEvaluationEffort>
  onChange(value: Effort): void
}) {
  const { t } = useTranslation()
  const levels = selection.policy?.efforts ?? []
  return (
    <NativeSelect
      id={id}
      disabled={!levels.length}
      value={selection.effort ?? ''}
      onChange={(event) => {
        const chosen = levels.find((level) => level === event.target.value)
        if (chosen) onChange(chosen)
      }}
    >
      {!levels.length && (
        <NativeSelectOption value="">{t(`ai.effortStates.${selection.policy?.effortStatus ?? 'unknown'}`)}</NativeSelectOption>
      )}
      {levels.map((level) => (
        <NativeSelectOption key={level} value={level}>
          {t(`ai.efforts.${level}`)}
        </NativeSelectOption>
      ))}
    </NativeSelect>
  )
}
