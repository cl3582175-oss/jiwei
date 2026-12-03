import { createHash } from 'node:crypto'
import record from './contextCalibration.json'

const { receipt, ...parameters } = record
// Historical plans identify the reviewed calibration, including the private
// observations. Bind its published parameters to that same immutable identity.
if (createHash('sha256').update(JSON.stringify(parameters)).digest('hex') !== receipt.parametersHash)
  throw new Error('CONTEXT_CALIBRATION_PARAMETERS_CHANGED')

export const calibration = parameters
export const CONTEXT_CALIBRATION_HASH = receipt.calibrationHash
