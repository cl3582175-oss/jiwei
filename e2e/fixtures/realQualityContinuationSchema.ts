import { isAbsolute } from 'node:path'
import { z } from 'zod'
import { Sha256Schema } from '../../src/shared/ragCore'

const absolute = z.string().min(1).refine(isAbsolute),
  count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  pin = z.strictObject({ path: absolute, sha256: Sha256Schema }),
  forwarded = z.strictObject({ generations: count, judges: count })

// Keep admission's data contract independent of its evidence readers. Both the
// plan and closed metadata reader can import this schema in either order.
export const RealQualityContinuationSchema = z
  .strictObject({
    ownerDirectory: absolute,
    parentPlan: pin,
    completion: pin,
    preparation: pin,
    preparationOwner: pin,
    authorization: pin,
    correctionPreparation: pin.optional(),
    resourceSuccessor: z.strictObject({ authorization: pin }).optional(),
    technicalTrial: z.strictObject({ authorization: pin, currentPreparation: pin.optional() }).optional(),
    parentJournal: z.strictObject({ journal: absolute, bytes: count, sha256: Sha256Schema, bindingHash: Sha256Schema, forwarded })
  })
  .superRefine((value, ctx) => {
    if (value.resourceSuccessor && value.technicalTrial)
      ctx.addIssue({ code: 'custom', message: 'Resource successor and technical trial are distinct continuation owners' })
  })
