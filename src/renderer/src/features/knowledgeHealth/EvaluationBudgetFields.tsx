import { Field, FieldLabel } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import type { EvaluationBudgetForm } from './evaluationForms'
import { useHealthText } from './useHealthText'

export function EvaluationBudgetFields({
  label,
  value,
  onChange,
  disabled = false
}: {
  label: string
  value: EvaluationBudgetForm
  onChange(value: EvaluationBudgetForm): void
  disabled?: boolean
}) {
  const text = useHealthText('evaluationDefinition')
  return (
    <fieldset disabled={disabled} className="flex min-w-0 flex-col gap-2">
      <legend className="mb-2 text-sm font-medium">{label}</legend>
      <div className="grid grid-cols-2 gap-3">
        {(['tokens', 'calls', 'seconds', 'cost'] as const).map((key) => (
          <Field key={key}>
            <FieldLabel>{text(key)}</FieldLabel>
            <Input
              type="number"
              aria-label={`${label} · ${text(key)}`}
              min={key === 'cost' ? '0' : '1'}
              step={key === 'cost' ? 'any' : '1'}
              value={value[key]}
              onChange={(event) => onChange({ ...value, [key]: event.target.value })}
            />
          </Field>
        ))}
      </div>
    </fieldset>
  )
}
