import { healthLocation } from './location'
export function gateOwnerKey() {
  const state = healthLocation.getSnapshot()
  return JSON.stringify([state.vaultId, state.authorityGeneration, state.session.scope])
}
export function currentGateOwner(owner: string, vaultId: string) {
  const state = healthLocation.getSnapshot()
  return state.vaultId === vaultId && state.session.scope.type === 'current' && gateOwnerKey() === owner
}
