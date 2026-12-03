import { healthLocation } from './location'

export function currentGovernanceOwner(ownerKey: string, vaultId: string) {
  const state = healthLocation.getSnapshot()
  return (
    state.vaultId === vaultId &&
    (state.session.scope.type === 'current' || (state.session.scope.type === 'vault' && state.session.scope.vaultId === vaultId)) &&
    JSON.stringify([state.vaultId, state.authorityGeneration, state.session.scope]) === ownerKey
  )
}
