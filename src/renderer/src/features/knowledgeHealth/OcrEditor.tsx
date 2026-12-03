import { v7 as uuidv7 } from 'uuid'
import type { HealthPatch } from '@shared/knowledgeHealth'
import type { SourceIR, SemanticUnit } from '@shared/ragCore'
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field'
import { Textarea } from '@/components/ui/textarea'
import { Badge } from '@/components/ui/badge'
import { draftText, type ParsingNode, type parsingAnchor } from './parsingModel'
import type { ParsingDraftOwner } from './parsingDraft'
import type { ParsingEditorMessages } from './messages'
import { OcrRegionEditor } from './OcrRegionEditor'
import { MetadataEditor } from './MetadataEditor'

export function OcrEditor({
  ir,
  node,
  anchor,
  patches,
  applied,
  owner,
  disabled,
  m
}: {
  ir: SourceIR
  node: ParsingNode
  anchor: Awaited<ReturnType<typeof parsingAnchor>>
  patches: HealthPatch[]
  applied: NonNullable<SemanticUnit['auxiliary']>
  owner: ParsingDraftOwner
  disabled: boolean
  m: ParsingEditorMessages
}) {
  const edited = patches.some((patch) => patch.type === 'text_correct' && patch.targetSpan.unitId === node.id),
    base = { operationId: uuidv7(), baseRevisionId: anchor.span.revisionId, anchor: anchor.span, beforeHash: anchor.beforeHash }
  return (
    <FieldGroup>
      {node.text !== null && anchor.span.textRange ? (
        <Field>
          <FieldLabel htmlFor="health-corrected-text">{ir.formatFamily === 'image' ? m.ocr : m.text}</FieldLabel>
          <Badge variant="secondary">{edited ? m.working : m.machine}</Badge>
          <Textarea
            id="health-corrected-text"
            data-testid="health-corrected-text"
            rows={5}
            disabled={disabled}
            maxLength={1_000_000}
            value={draftText(ir, node, patches)}
            onChange={(event) => {
              const text = event.target.value
              owner.replace(
                (patch) => patch.type === 'text_correct' && patch.targetSpan.unitId === node.id,
                text === anchor.text
                  ? null
                  : { ...base, type: 'text_correct', targetSpan: anchor.span, replacementText: text, reason: 'HUMAN_CORRECTION' }
              )
            }}
          />
        </Field>
      ) : (
        <p>{m.noText}</p>
      )}
      {(node.ocrPageFrame ||
        ir.issues.some(
          (issue) => /^(?:OCR_|MODEL_GROUNDING_)/.test(issue.code) && issue.spans.some((span) => span.unitId === node.id)
        )) && <OcrRegionEditor node={node} anchor={anchor} owner={owner} disabled={disabled} m={m} />}
      <MetadataEditor source={ir.rootRef} anchor={anchor} patches={patches} applied={applied} owner={owner} disabled={disabled} m={m} />
    </FieldGroup>
  )
}
