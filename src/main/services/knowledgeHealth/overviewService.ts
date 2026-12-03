import type { HealthInput } from '@shared/knowledgeHealthSchemas'
import { healthContext, healthOperation } from './healthContext'
import { userId } from '../device'
import { IssueResolutionOwner } from './issueResolution'

export function readIssueResolution(raw: HealthInput<'readIssueResolution'>) {
  return healthOperation('readIssueResolution', raw, (input) => new IssueResolutionOwner(healthContext(), userId()).read(input))
}

export function previewIssueResolution(raw: HealthInput<'previewIssueResolution'>) {
  return healthOperation('previewIssueResolution', raw, (input) => new IssueResolutionOwner(healthContext(), userId()).preview(input))
}

export function confirmIssueResolution(raw: HealthInput<'confirmIssueResolution'>) {
  return healthOperation('confirmIssueResolution', raw, (input) => new IssueResolutionOwner(healthContext(), userId()).confirm(input))
}
