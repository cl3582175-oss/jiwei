import { z } from 'zod'
import { GoldAtomSchema, type GoldAtom } from '@shared/ragCore'
import { canonicalGoldBindingReferences } from '@shared/ragEvidenceGold'

export const GOLD_EVIDENCE_ENCODING = 'gold-evidence-atom-v1'
export const assertionSchema = z.strictObject({
  encoding: z.literal(GOLD_EVIDENCE_ENCODING),
  fact: GoldAtomSchema.shape.fact,
  fieldAssertions: GoldAtomSchema.shape.fieldAssertions
})
export const originSchema = GoldAtomSchema.shape.humanOrigin.omit({ basis: true })
export const equivalenceMetadata = GoldAtomSchema.shape.equivalencePolicy.omit({ acceptedExpressions: true })
export const units = (atom: Pick<GoldAtom, 'fieldAssertions' | 'requiredContext'>) =>
  [
    ...new Set([
      ...atom.fieldAssertions.flatMap((assertion) => (assertion.unit === null ? [] : [assertion.unit])),
      ...atom.requiredContext.flatMap((context) => context.units)
    ])
  ].sort()

export function checkedGold(input: GoldAtom): GoldAtom {
  const atom = GoldAtomSchema.parse(input)
  if (!atom.humanOrigin.authorRef.trim() || !atom.humanOrigin.basis.trim()) throw new Error('GOLD_HUMAN_ORIGIN_INVALID')
  return atom
}

/** Canonical encoding for the existing eval_evidence_atoms owner. This performs
 * no writes and grants no human confirmation. The dataset producer must obtain
 * that confirmation, stamp its real actor, authorize persistence and freeze the
 * full cases/gold/rubric collection. Legacy/Q0 encodings are not auto-promoted. */
export function encodeGoldEvidenceAtom(input: GoldAtom) {
  const atom = checkedGold(input)
  const fields = encodeGoldEvidenceFields(atom)
  return {
    metadata: {
      ...fields.metadata,
      human_origin: JSON.stringify({ authorRef: atom.humanOrigin.authorRef, confirmedAt: atom.humanOrigin.confirmedAt })
    },
    payloads: { ...fields.payloads, humanBasis: Buffer.from(atom.humanOrigin.basis) }
  }
}

/** The same original/fact encoding for draft proposals; no author placeholders
 * or confirmation are manufactured. The dataset owner stores null human origin. */
export function encodeGoldEvidenceFields(input: Omit<GoldAtom, 'humanOrigin'>) {
  canonicalGoldBindingReferences([input])
  const atom = {
    ...input,
    fact: GoldAtomSchema.shape.fact.parse(input.fact),
    fieldAssertions: GoldAtomSchema.shape.fieldAssertions.parse(input.fieldAssertions),
    equivalencePolicy: GoldAtomSchema.shape.equivalencePolicy.parse(input.equivalencePolicy)
  }
  return {
    metadata: {
      source_key: atom.datasetSourceKey,
      root_type: atom.rootRef.entityType,
      root_id: atom.rootRef.entityId,
      original_hash: atom.originalHash,
      native_spans: JSON.stringify(atom.nativeSpans),
      units: JSON.stringify(units(atom)),
      equivalence_policy: JSON.stringify({ version: atom.equivalencePolicy.version })
    },
    payloads: {
      assertion: Buffer.from(JSON.stringify({ encoding: GOLD_EVIDENCE_ENCODING, fact: atom.fact, fieldAssertions: atom.fieldAssertions })),
      requiredContext: Buffer.from(JSON.stringify(atom.requiredContext)),
      equivalence: Buffer.from(JSON.stringify(atom.equivalencePolicy))
    }
  }
}
