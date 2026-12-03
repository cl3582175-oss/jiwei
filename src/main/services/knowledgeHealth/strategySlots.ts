/** Finite Main-owned alternate slots. They never replace default ingestion
 * selections; the queue guard keeps their monotonic selection revision. */
export const strategySlots = {
  text: { base: 'text-projection-v1', alternate: 'strategy-text-projection-v1', algorithm: 'document-structure' },
  document: { base: 'document-projection-v1', alternate: 'strategy-document-projection-v1', algorithm: 'document-structure' },
  pdf: { base: 'pdf-projection-v1', alternate: 'strategy-pdf-projection-v1', algorithm: 'document-structure' },
  code: { base: 'code-projection-v1', alternate: 'strategy-code-projection-v1', algorithm: 'code-structure' },
  table: { base: 'table-projection-v1', alternate: 'strategy-table-projection-v1', algorithm: 'table-structure' },
  note: { base: 'native-projection-v1', alternate: 'strategy-native-projection-v1', algorithm: 'native-structure' },
  recognition: { base: 'recognition-projection-v1', alternate: 'strategy-recognition-projection-v1', algorithm: 'recognition-structure' },
  media: { base: 'media-projection-v1', alternate: 'strategy-media-projection-v1', algorithm: 'media-structure' },
  subtitles: { base: 'subtitles-projection-v1', alternate: 'strategy-subtitles-projection-v1', algorithm: 'subtitle-structure' }
} as const
export type StrategySourceFamily = keyof typeof strategySlots
export type StrategyRecipeSelector = (typeof strategySlots)[StrategySourceFamily]['alternate']
export function strategyBaseSelector(selector: string): string {
  return Object.values(strategySlots).find((slot) => slot.alternate === selector)?.base ?? selector
}
