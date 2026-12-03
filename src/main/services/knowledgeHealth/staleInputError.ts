/** Shared error identity without loading source readers or desktop owners. */
export class StaleInputError extends Error {
  readonly permanent = true
  readonly code = 'STALE_INPUT'
  constructor(reason = 'STALE_INPUT') {
    super(reason)
    this.name = 'StaleInputError'
  }
}
