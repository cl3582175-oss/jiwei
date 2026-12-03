import { app } from 'electron'
import { join } from 'node:path'
import { DocumentRuntimeStore } from './documentRuntime'

/** One Main-owned location for both installation and actual parser leases. */
export function documentComponent() {
  const root = join(app.getPath('userData'), 'components', 'docling')
  return {
    store: new DocumentRuntimeStore(root),
    nativeStore: new DocumentRuntimeStore(root, 'native'),
    resourcesDir: join(app.isPackaged ? app.getAppPath() + '.unpacked' : app.getAppPath(), 'resources', 'parsers', 'docling')
  }
}
