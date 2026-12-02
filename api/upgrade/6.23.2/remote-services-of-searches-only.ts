import type { UpgradeScript } from '@data-fair/lib-node/upgrade-scripts.js'

// the sources of virtual datasets and of editable datasets are now listed from the datasets: the
// remote service mirroring a master data dataset only serves its single and bulk searches
const upgradeScript: UpgradeScript = {
  description: 'Keep the remote services of master data for their searches only',
  async exec (db, debug) {
    const remoteServices = db.collection('remote-services')
    let deleted = 0
    for await (const service of remoteServices.find({ id: /^dataset:/ }, { projection: { id: 1 } })) {
      const dataset = await db.collection('datasets').findOne({ id: service.id.replace(/^dataset:/, '') }, { projection: { masterData: 1 } })
      const masterData = dataset?.masterData
      if (!masterData?.singleSearchs?.length && !masterData?.bulkSearchs?.length) {
        await remoteServices.deleteOne({ id: service.id })
        deleted++
      }
    }
    debug(`deleted ${deleted} remote services of datasets without searches`)
    const updated = await remoteServices.updateMany(
      { $or: [{ virtualDatasets: { $exists: true } }, { standardSchema: { $exists: true } }] },
      { $unset: { virtualDatasets: 1, standardSchema: 1 } }
    )
    debug(`removed the virtualDatasets and standardSchema blocks of ${updated.modifiedCount} remote services`)
  }
}

export default upgradeScript
