import { join } from 'node:path'
/** Content-addressed storage owner; callers supply the opened vault's asset directory. */
export function storedAssetPath(directory: string, id: string, ext: string): string {
  if (!/^[a-f0-9]{64}$/.test(id) || !/^[a-z0-9]{1,10}$/.test(ext)) throw new Error('INVALID_ASSET_IDENTITY')
  return join(directory, id.slice(0, 2), id.slice(2, 4), `${id}.${ext}`)
}
