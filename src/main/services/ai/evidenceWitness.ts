/** The wire witness has one serializer. Its IDs/hashes are certified by the
 * message ledger; formatting alone never registers evidence or grants access. */
export function renderEvidenceWitness(id: string, n: number, contentHash: string, text: string): string {
  return `<jiwei-evidence id="${id}" n="${n}" hash="${contentHash}">\n${text}\n</jiwei-evidence id="${id}">`
}
