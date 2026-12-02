// Synchronize data with the users/organizations directory.
// Useful both for functionalities and to help respect GDPR rules.

import { type Application } from 'express'
import config from '#config'
import mongo from '#mongo'
import filesStorage from '#files-storage'
import * as datasetsService from '../datasets/service.ts'
import { ownerDir } from '../datasets/utils/files.ts'
import { stampHistorizeMany } from '../integrity/outbox.ts'
import { markStale } from '../misc/utils/text-search/mark-stale.ts'
import { syncDataset as syncRemoteService } from '../remote-services/service.ts'

export type Identity = { type: string, id: string, name?: string }
type Department = { id: string, name: string }
type Partner = { id: string, name: string }

// resources displayed with their owner name and carrying user permissions
const resourceCollectionNames = ['applications', 'datasets']
// all collections holding owned documents (deleted along with the identity);
// applications-keys and journals only store the owner type/id(/department) for filtering, no names
const ownedCollectionNames = [...resourceCollectionNames, 'applications-keys', 'journals']
// superadmin-managed resources carrying privateAccess grants (and permissions for remote-services)
const privateAccessCollectionNames = ['remote-services', 'base-applications']

// notify a name change across all resources owned by, shared with or authored by an identity
export const renameIdentity = async (identity: Identity, departments?: Department[], partners?: Partner[]) => {
  for (const c of resourceCollectionNames) {
    const collection = mongo.db.collection(c)
    const ownerFilter = { 'owner.type': identity.type, 'owner.id': identity.id }
    await collection.updateMany(ownerFilter, { $set: { 'owner.name': identity.name } })
    if (departments) {
      for (const department of departments) {
        const departmentFilter = { 'owner.type': identity.type, 'owner.id': identity.id, 'owner.department': department.id }
        await collection.updateMany(departmentFilter, { $set: { 'owner.departmentName': department.name } })
      }
      // the directory sends the complete list of departments: a department missing from it was
      // deleted, its resources keep the id (still reachable by the organization admins) but not the name
      await collection.updateMany(
        { ...ownerFilter, 'owner.department': { $exists: true, $nin: departments.map(d => d.id) } },
        { $unset: { 'owner.departmentName': 1 } }
      )
    }

    // permissions granted to other organizations are only meaningful inside a partnership:
    // the directory sends the complete list of partners, what is not in it was withdrawn
    if (identity.type === 'organization' && partners) {
      const partnerIds = partners.map(p => p.id)
      const cursor = collection.find({ ...ownerFilter, permissions: { $elemMatch: { type: 'organization', id: { $nin: [identity.id, ...partnerIds] } } } })
      for await (const doc of cursor) {
        const permissions = doc.permissions.filter((permission: any) => permission.type !== 'organization' || permission.id === identity.id || partnerIds.includes(permission.id))
        await collection.updateOne({ id: doc.id }, { $set: { permissions } })
        if (c === 'datasets') await stampHistorizeMany({ id: doc.id })
      }
    }
    if (c === 'datasets' || c === 'applications') {
      // owner.name and owner.departmentName are indexed, so the bulk $set above just staleified
      // every owner-name token; the worker recomputes them.
      await markStale(collection, ownerFilter)
    }

    // permissions
    const cursor1 = collection.find({ permissions: { $elemMatch: { type: identity.type, id: identity.id } } })
    for await (const doc of cursor1) {
      for (const permission of doc.permissions) {
        if (permission.type === identity.type && permission.id === identity.id) {
          permission.name = identity.name
        }
      }
      await collection.updateOne({ id: doc.id }, { $set: { permissions: doc.permissions } })
    }
  }

  // privateAccess grants live on superadmin-managed resources
  for (const c of privateAccessCollectionNames) {
    const collection = mongo.db.collection(c)
    const cursor2 = collection.find({ privateAccess: { $elemMatch: { type: identity.type, id: identity.id } } })
    for await (const doc of cursor2) {
      for (const privateAccess of doc.privateAccess) {
        if (privateAccess.type === identity.type && privateAccess.id === identity.id) {
          privateAccess.name = identity.name
        }
      }
      await collection.updateOne({ id: doc.id }, { $set: { privateAccess: doc.privateAccess } })
    }
  }

  // settings and limits
  await mongo.db.collection('settings').updateOne({ type: identity.type, id: identity.id, department: { $exists: false } }, { $set: { name: identity.name } }, { upsert: true })
  await mongo.db.collection('limits').updateOne({ type: identity.type, id: identity.id }, { $set: { name: identity.name } })

  // dataset.masterData.shareOrgs
  if (identity.type === 'organization') {
    const cursor = mongo.datasets.find({ 'masterData.shareOrgs': { $elemMatch: { id: identity.id } } })
    for await (const dataset of cursor) {
      for (const shareOrg of dataset.masterData?.shareOrgs ?? []) {
        if (shareOrg.id === identity.id) {
          shareOrg.name = identity.name
        }
      }
      await mongo.datasets.updateOne({ id: dataset.id }, { $set: { masterData: dataset.masterData } })
    }
    // master data is shared with partners, a share to a former partner is withdrawn
    if (partners) {
      const partnerIds = partners.map(p => p.id)
      const filter = { 'owner.type': 'organization', 'owner.id': identity.id, 'masterData.shareOrgs': { $elemMatch: { id: { $nin: partnerIds } } } }
      const sharedDatasetIds = await mongo.datasets.distinct('id', filter)
      // shareOrgs ids are covered by the integrity hash, stamp before the $pull invalidates the filter
      await stampHistorizeMany(filter)
      await mongo.datasets.updateMany(filter, { $pull: { 'masterData.shareOrgs': { id: { $nin: partnerIds } } } } as any)
      // the shares are mirrored in the privateAccess of the master data remote service
      for (const datasetId of sharedDatasetIds) {
        const dataset = await mongo.datasets.findOne({ id: datasetId })
        if (dataset) await syncRemoteService(dataset)
      }
    }

    // dataset.masterData.virtualDatasets.freeOrgs: same rules as shareOrgs, a withdrawn free share
    // changes what the virtual parents of the dataset are billed
    await mongo.datasets.updateMany(
      { 'masterData.virtualDatasets.freeOrgs.id': identity.id },
      { $set: { 'masterData.virtualDatasets.freeOrgs.$[o].name': identity.name } },
      { arrayFilters: [{ 'o.id': identity.id }] }
    )
    if (partners) {
      const partnerIds = partners.map(p => p.id)
      const filter = { 'owner.type': 'organization', 'owner.id': identity.id, 'masterData.virtualDatasets.freeOrgs': { $elemMatch: { id: { $nin: partnerIds } } } }
      const freeDatasetIds = await mongo.datasets.distinct('id', filter)
      // freeOrgs ids are covered by the integrity hash, stamp before the $pull invalidates the filter
      await stampHistorizeMany(filter)
      await mongo.datasets.updateMany(filter, { $pull: { 'masterData.virtualDatasets.freeOrgs': { id: { $nin: partnerIds } } } } as any)
      await datasetsService.refreshVirtualParents(freeDatasetIds)
    }
  }
}

// remove resources owned, permissions and the whole data directory (created/updated only hold the user id)
export const deleteIdentity = async (app: Application, identity: Identity) => {
  const datasetsCursor = mongo.db.collection('datasets').find({ 'owner.type': identity.type, 'owner.id': identity.id })
  for await (const dataset of datasetsCursor) {
    await datasetsService.deleteDataset(app, dataset)
  }

  for (const c of ownedCollectionNames) {
    const collection = mongo.db.collection(c)
    await collection.deleteMany({ 'owner.type': identity.type, 'owner.id': identity.id })
  }

  for (const c of resourceCollectionNames) {
    const collection = mongo.db.collection(c)
    // permissions
    const cursor = collection.find({ permissions: { $elemMatch: { type: identity.type, id: identity.id } } })
    for await (const doc of cursor) {
      const permissions = doc.permissions.filter((permission: any) => permission.type !== identity.type || permission.id !== identity.id)
      await collection.updateOne({ id: doc.id }, { $set: { permissions } })
      if (c === 'datasets') await stampHistorizeMany({ id: doc.id })
    }
  }

  // remove grants on superadmin-managed resources too
  await mongo.db.collection('remote-services').updateMany(
    { permissions: { $elemMatch: { type: identity.type, id: identity.id } } },
    { $pull: { permissions: { type: identity.type, id: identity.id } } } as any
  )
  for (const c of privateAccessCollectionNames) {
    await mongo.db.collection(c).updateMany(
      { privateAccess: { $elemMatch: { type: identity.type, id: identity.id } } },
      { $pull: { privateAccess: { type: identity.type, id: identity.id } } } as any
    )
  }

  // settings and limits
  await mongo.db.collection('settings').deleteMany({ type: identity.type, id: identity.id })
  await mongo.db.collection('limits').deleteOne({ type: identity.type, id: identity.id })

  // dataset.masterData.shareOrgs (the remote service privateAccess mirror was pulled above)
  if (identity.type === 'organization') {
    const filter = { 'masterData.shareOrgs': { $elemMatch: { id: identity.id } } }
    // shareOrgs ids are covered by the integrity hash, stamp before the $pull invalidates the filter
    await stampHistorizeMany(filter)
    await mongo.datasets.updateMany(filter, { $pull: { 'masterData.shareOrgs': { id: identity.id } } } as any)
    // the virtual datasets that benefited from these free shares belonged to the deleted organization
    const freeFilter = { 'masterData.virtualDatasets.freeOrgs.id': identity.id }
    await stampHistorizeMany(freeFilter)
    await mongo.datasets.updateMany(freeFilter, { $pull: { 'masterData.virtualDatasets.freeOrgs': { id: identity.id } } } as any)
  }

  // whole data directory
  await filesStorage.removeDir(ownerDir(identity))
}

type ReportItem = { title: string, href: string }
type ReportSection = { collection: string, items: ReportItem[] }
type IdentityReport = {
  owns: ReportSection[],
  hasPermissions: ReportSection[],
  hasCreated?: ReportSection[],
  hasUpdated?: ReportSection[]
}

// produce a report of every piece of data in the service related to an identity
export const reportIdentity = async (query: Pick<Identity, 'type' | 'id'>): Promise<IdentityReport> => {
  const collections = [
    { id: 'remote-services', title: 'Configurations de services' },
    { id: 'applications', title: 'Configurations d\'applications' },
    { id: 'datasets', title: 'Jeux de données' }
  ]
  const report: IdentityReport = {
    owns: [],
    hasPermissions: []
  }
  for (const c of collections) {
    const collection = mongo.db.collection(c.id)
    const results = (await collection.find({ 'owner.type': query.type, 'owner.id': query.id }).toArray())
    report.owns.push({ collection: c.title, items: results.map(item => ({ title: item.title || item.id, href: config.publicUrl + '/' + c.id.substring(0, c.id.length - 1) + '/' + item.id + '/description' })) })
    // permissions
    const cursor = collection.find({ permissions: { $elemMatch: { type: query.type, id: query.id } } })
    const permissions: ReportItem[] = []
    for await (const doc of cursor) {
      if (doc.permissions.filter((permission: any) => permission.type === query.type && permission.id === query.id).length) {
        permissions.push({ title: doc.title || doc.id, href: config.publicUrl + '/' + c.id.substring(0, c.id.length - 1) + '/' + doc.id + '/description' })
      }
    }
    report.hasPermissions.push({ collection: c.title, items: permissions })

    // created/updated events
    if (query.type === 'user') {
      report.hasCreated = report.hasCreated || []
      report.hasUpdated = report.hasUpdated || []
      const hasCreatedResults = (await collection.find({ 'createdBy.id': query.id }).toArray())
      report.hasCreated.push({ collection: c.title, items: hasCreatedResults.map(item => ({ title: item.title || item.id, href: config.publicUrl + '/' + c.id.substring(0, c.id.length - 1) + '/' + item.id + '/description' })) })
      const hasUpdatedResults = (await collection.find({ 'updatedBy.id': query.id }).toArray())
      report.hasUpdated.push({ collection: c.title, items: hasUpdatedResults.map(item => ({ title: item.title || item.id, href: config.publicUrl + '/' + c.id.substring(0, c.id.length - 1) + '/' + item.id + '/description' })) })
    }
  }
  return report
}
