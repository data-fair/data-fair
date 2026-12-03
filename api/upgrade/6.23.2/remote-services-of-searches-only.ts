import type { UpgradeScript } from '@data-fair/lib-node/upgrade-scripts.js'

// the sources of virtual datasets and of editable datasets are now listed from the datasets: the
// remote service mirroring a master data dataset only serves its single and bulk searches
const upgradeScript: UpgradeScript = {
  description: 'Keep the remote services of master data for their searches only',
  async exec (db, debug) {
    const remoteServices = db.collection('remote-services')
    const datasets = db.collection('datasets')

    // a public remote service listed its dataset in the selectors of every account
    const publicIds = (await remoteServices.find({ id: /^dataset:/, public: true }, { projection: { id: 1 } }).toArray())
      .map(s => s.id.replace(/^dataset:/, ''))
    const visibleFilter = { id: { $in: publicIds }, 'masterData.visibleToAll': { $ne: true } }
    // masterData is covered by the integrity hash: stamp the change like stampHistorizeMany
    await datasets.updateMany({ ...visibleFilter, 'integrity.active': true }, { $set: { _needsHistorizing: { context: { operation: 'update', origin: 'propagation' } } } })
    const visible = await datasets.updateMany(visibleFilter, { $set: { 'masterData.visibleToAll': true } })
    debug(`made ${visible.modifiedCount} master data datasets visible to all accounts`)

    let deleted = 0
    for await (const service of remoteServices.find({ id: /^dataset:/ }, { projection: { id: 1 } })) {
      const dataset = await datasets.findOne({ id: service.id.replace(/^dataset:/, '') }, { projection: { masterData: 1 } })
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
