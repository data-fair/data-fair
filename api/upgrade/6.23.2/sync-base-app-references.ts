import type { UpgradeScript } from '@data-fair/lib-node/upgrade-scripts.js'
import { baseAppReference } from '../../src/base-applications/operations.ts'

const upgradeScript: UpgradeScript = {
  description: 'The base application stored on each application carries its title, version, name, description and deprecation',
  async exec (db, debug) {
    const baseApps = db.collection('base-applications').find({})
    for await (const baseApp of baseApps) {
      const reference = baseAppReference(baseApp)
      const a = await db.collection('applications').updateMany({ url: baseApp.url }, { $set: { baseApp: reference } })
      const d = await db.collection('applications').updateMany({ urlDraft: baseApp.url }, { $set: { baseAppDraft: reference } })
      if (a.modifiedCount || d.modifiedCount) debug(`${baseApp.url}: ${a.modifiedCount} applications, ${d.modifiedCount} drafts`)
    }
  }
}

export default upgradeScript
