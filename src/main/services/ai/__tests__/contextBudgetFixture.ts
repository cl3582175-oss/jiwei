import type { BuiltModel, ModelRequest } from '../model'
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

/** Exercise the same controlled transport for direct calls and for chat's
 * prevalidated target, keeping its request-scoped capture and budget guards. */
export function controlledModelTransport(
  actual: typeof import('../model'),
  configure: (request: ModelRequest, build: (request: ModelRequest) => BuiltModel) => BuiltModel
) {
  const prepareModel = (request: ModelRequest) => {
    const prepared = actual.prepareModel(request)
    return {
      ...prepared,
      build: (options: Parameters<typeof prepared.build>[0] = {}) =>
        configure({ ...request, ...options }, (merged) => prepared.build(merged))
    }
  }
  return { ...actual, prepareModel, buildModel: (request: ModelRequest) => prepareModel(request).build() }
}
