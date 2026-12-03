import { CONTEXT_CALIBRATION_HASH, type ContextModelProfile } from '../contextPlan'

/** Explicit transport-fixture capability. This exercises production accounting;
 * it is not evidence that the named fake model or endpoint has these capabilities. */
export function controlledContextProfile(model = 'controlled', context = 1_000_000): ContextModelProfile {
  return {
    model,
    context,
    contextSource: 'provider',
    calibrationHash: CONTEXT_CALIBRATION_HASH,
    imageTokens: 1024,
    reasoning: 'included-in-output'
  }
}
