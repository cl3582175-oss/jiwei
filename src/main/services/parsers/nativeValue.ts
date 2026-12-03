/** Accept a decimal only when its meaningful decimal digits survive the JS-number transport. */
export function nativeDecimal(lexical: string): number | null {
  const canonical = (text: string): string | null => {
    const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text)
    if (!match || !(match[2] || match[3])) return null
    let digits = (match[2] + (match[3] ?? '')).replace(/^0+/, '')
    if (!digits) return '0'
    let exponent = Number(match[4] ?? 0) - (match[3]?.length ?? 0)
    if (!Number.isSafeInteger(exponent)) return null
    const zeros = /0+$/.exec(digits)?.[0].length ?? 0
    if (zeros) {
      digits = digits.slice(0, -zeros)
      exponent += zeros
    }
    return `${match[1] === '-' ? '-' : ''}${digits}e${exponent}`
  }
  const number = Number(lexical),
    normalized = canonical(lexical)
  return normalized !== null &&
    Number.isFinite(number) &&
    (!Number.isInteger(number) || Number.isSafeInteger(number)) &&
    normalized === canonical(String(number))
    ? number
    : null
}
