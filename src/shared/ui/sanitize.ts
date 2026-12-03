/** 外部围栏永远只是文字。实体与全角字符只用于识别，不改变其余原文。 */
export function neutralizeUiFences(text: string): string {
  return text.replace(
    /^([ \t]*(?:(?:>[ \t]*)|(?:[-+*][ \t]+)|(?:\d+[.)][ \t]+))*(?:(?:`|｀|&#(?:0*96|x0*60);?|&grave;){3,}|~{3,})[ \t]*)jiwei-ui(?!-blocked)([^\r\n]*)/gim,
    (_match, fence: string, rest: string) => `${fence}jiwei-ui-blocked${rest}`
  )
}

/** The same display escape is used by the external-data
 * wrapper and the transport snapshot hash. The original hash is kept separately. */
export function neutralizeExternalData(text: string): string {
  return neutralizeUiFences(text.replace(/<\/?external-data/gi, (match) => match.replace('<', '‹')))
}

/** A label is data too. Escape before inserting it into a main-owned marker;
 * deleting quotes changes the label and leaves tag/control syntax in it. */
export function externalDataAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/\r/g, '&#13;')
    .replace(/\n/g, '&#10;')
    .replace(/\t/g, '&#9;')
}
