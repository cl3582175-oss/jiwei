import type { SourceLocation } from './ragCore'

/** A displayed original cell row, not an authorization or a logical unit ID. */
export const originalTableRowId = (location: Extract<SourceLocation, { kind: 'sheet' }>): string =>
  JSON.stringify(['original-table', location.revisionId, location.sheetId, location.sheetName, location.region])
