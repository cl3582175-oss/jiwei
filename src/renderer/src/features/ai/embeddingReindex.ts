/** Shared by the embedding section's direct and delayed rebuild gestures. */
export function createEmbeddingReindexActions(reindex: () => Promise<void>, onError: (cause: unknown) => void) {
  const run = async () => {
    try {
      await reindex()
    } catch (cause) {
      onError(cause)
    }
  }
  return {
    run,
    schedule() {
      setTimeout(() => void run(), 300)
    }
  }
}
