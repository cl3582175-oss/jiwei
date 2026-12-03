import { readRegisteredVaultAsync } from '../main/services/knowledgeHealth/vaultReadCore'
import type { VaultReadRequest } from '../main/services/knowledgeHealth/vaultReadProtocol'
// Dedicated one-shot utility process. No parser singleton or main app imports.
process.parentPort.once('message', async ({ data }: { data: VaultReadRequest }) => {
  const result = await readRegisteredVaultAsync(data)
  process.parentPort.once('message', ({ data }: { data: { close?: boolean } }) => {
    if (data?.close === true) process.exit(0)
  })
  process.parentPort.postMessage(result)
})
