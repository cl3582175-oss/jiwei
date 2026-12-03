/** These are memory/serialization bounds, never content/chunk boundaries.
 * Failure preserves the entire saved draft and writes no partial preview. */
export function createDraftAuxiliaryBudget() {
  let bytes = 0
  return (value: string) => {
    bytes += Buffer.byteLength(value)
    if (bytes > 16 * 1024 * 1024) throw new Error('RESOURCE_LIMIT')
  }
}

export function encodeDraftChange(value: unknown): Buffer {
  let bytes = 0,
    entries = 0
  // Bound the expanded graph during traversal, before JSON.stringify can
  // assemble an unbounded repeated-source/auxiliary/projection string.
  const text = JSON.stringify(value, (key, item) => {
    bytes += Buffer.byteLength(JSON.stringify(key)) + 2
    bytes += typeof item === 'string' ? Buffer.byteLength(JSON.stringify(item)) : 16
    if (++entries > 1_000_000 || bytes > 64 * 1024 * 1024) throw new Error('RESOURCE_LIMIT')
    return item
  })
  return Buffer.from(text)
}
