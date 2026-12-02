import type { UpgradeScript } from '@data-fair/lib-node/upgrade-scripts.js'

// virtual datasets no longer go through remote services: a dataset that only had the "Virtual
// datasets creation" box gets no service any more, the others lose their virtualDatasets block
const upgradeScript: UpgradeScript = {
  description: 'Remove the virtual datasets part of the remote services mirroring master data',
  async exec (db, debug) {
    const remoteServices = db.collection('remote-services')
    let deleted = 0
    for await (const service of remoteServices.find({ id: /^dataset:/, virtualDatasets: { $exists: true } }, { projection: { id: 1 } })) {
      const dataset = await db.collection('datasets').findOne({ id: service.id.replace(/^dataset:/, '') }, { projection: { masterData: 1 } })
      const masterData = dataset?.masterData
      if (!masterData?.singleSearchs?.length && !masterData?.bulkSearchs?.length && !masterData?.standardSchema?.active) {
        await remoteServices.deleteOne({ id: service.id })
        deleted++
      }
    }
    debug(`deleted ${deleted} remote services of datasets with only virtual datasets enabled`)
    const updated = await remoteServices.updateMany({ virtualDatasets: { $exists: true } }, { $unset: { virtualDatasets: 1 } })
    debug(`removed the virtualDatasets block of ${updated.modifiedCount} remote services`)
  }
}

export default upgradeScript
