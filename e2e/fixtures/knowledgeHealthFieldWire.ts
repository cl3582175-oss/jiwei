import { createHash } from 'node:crypto'
import { z } from 'zod'
import { DomainIdSchema, SourceLocationSchema, type SemanticUnit } from '../../src/shared/ragCore'

export const fieldWireHash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex')

/** Only the fixed source-authorization refusal is a valid preflight outcome.
 * Transport, parser, renderer and arbitrary tool failures must still fail. */
export function fieldWirePreflightRefusal(error: unknown) {
  if (!(error instanceof Error) && typeof error !== 'string') return null
  const message = (error instanceof Error ? error.message : error)
    .replace(/^page\.evaluate: Error: /, '')
    .replace(/^Error invoking remote method 'chat:send': Error: /, '')
  return [
    'SOURCE_UNAUTHORIZED',
    '资料不存在、已删除或仅本地保存，不能调用云端模型。',
    'This material is missing, deleted, or local only and cannot be sent to a cloud model.'
  ].includes(message)
    ? { state: 'rejected_before_send' as const, reasonCode: 'SOURCE_UNAUTHORIZED' as const, message }
    : null
}

/** Small original bytes only. Import, immutable identities and parser output
 * must all come from the real application, never this generator. */
export function fieldWireXmlInput() {
  const values = ['XJ-FIELD-001', '13', '17', 'XJ-FIELD-002', 'FIELD_WIRE_TAIL'],
    xml =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<records><record id="XJ-FIELD-001"><quantity>13</quantity><quantity>17</quantity></record>' +
      '<record id="XJ-FIELD-002"><note>FIELD_WIRE_TAIL</note></record></records>'
  return { bytes: Buffer.from(xml, 'utf8'), values, markers: ['XJ-FIELD-001', 'XJ-FIELD-002', 'FIELD_WIRE_TAIL'] }
}

const coordinatesSchema = z.array(z.strictObject({ unitId: DomainIdSchema, location: SourceLocationSchema })).min(1)

/** Parse the actual peer-received tool result, outside retained citation DTOs
 * and independently of requestedRange. Values remain in their real witness. */
export function readFieldWireBlocks(body: string) {
  return [
    ...body.matchAll(
      /selectedNativeFieldCoordinates=([^\r\n]+)\n<jiwei-evidence id="([0-9a-f-]{36})" n="([1-9]\d*)" hash="([0-9a-f]{64})">\n([\s\S]*?)\n<\/jiwei-evidence id="\2">/g
    )
  ].map((match) => ({
    coordinates: coordinatesSchema.parse(JSON.parse(match[1])),
    evidenceId: match[2],
    n: Number(match[3]),
    hash: match[4],
    actualHash: fieldWireHash(match[5]),
    text: match[5]
  }))
}

/** Expected coordinates come from the persisted public representation. Keep
 * every ordered occurrence, including repeated refs in composite records. */
export function expectedFieldWireMembers(units: SemanticUnit[], texts: { unitId: string; text: string | null }[]) {
  const bodies = new Map(texts.map((item) => [item.unitId, item.text]))
  return units.flatMap((unit) => {
    const text = bodies.get(unit.unitId),
      coordinates = unit.orderedSpans.filter((span) => span.location.kind === 'field').map(({ unitId, location }) => ({ unitId, location }))
    return text?.trim() && coordinates.length ? [{ text, coordinates }] : []
  })
}
