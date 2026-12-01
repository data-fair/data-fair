// Mongo-backed operations of the fragments feature: see docs/architecture/fragments.md
import mongo from '#mongo'
import type { Permission, WhoHint } from '#types'
import type { AccountKeys, SessionState, SessionStateAuthenticated } from '@data-fair/lib-express'
import { i18nHttpError, i18nMessage } from '../misc/utils/i18n-errors.ts'
import * as permissions from '../misc/utils/permissions.ts'
import { clearApplicationKeysCaches } from '../misc/utils/application-key.ts'
import { stampHistorize } from '../integrity/operations.ts'
import {
  type PartOf, type FragmentResourceType, type FragmentLike, type FragmentRefusal,
  partOfCollectionName, resourceTypeToPartOfType, PART_OF_CHANGE_OPERATIONS,
  deriveFragmentPermissions, validatePartOf
} from './operations.ts'

const collection = (type: PartOf['type']) => partOfCollectionName(type) === 'datasets' ? mongo.datasets : mongo.applications

export const getParent = async (partOf: PartOf) => {
  return collection(partOf.type).findOne({ id: partOf.id })
}

const fragmentsFilter = (type: PartOf['type'], id: string) => ({ 'partOf.type': type, 'partOf.id': id })

type OwnerLike = { type: string, id: string, department?: string }
// the fragments a parent may WRITE to (ACL sync, delete cascade) are those of its own owner. A fragment
// orphaned by a race or an integrity restore still points to its dead parent's id, and ids can be
// chosen (PUT): another owner creating a resource under that id must not adopt, re-ACL or delete it.
const ownedFragmentsFilter = (type: PartOf['type'], id: string, owner: OwnerLike) => ({
  ...fragmentsFilter(type, id),
  'owner.type': owner.type,
  'owner.id': owner.id,
  'owner.department': owner.department ?? null
})

export const countFragments = async (type: PartOf['type'], id: string): Promise<number> => {
  const [nbDatasets, nbApplications] = await Promise.all([
    mongo.datasets.countDocuments(fragmentsFilter(type, id)),
    mongo.applications.countDocuments(fragmentsFilter(type, id))
  ])
  return nbDatasets + nbApplications
}

export const findFragments = async (type: PartOf['type'], id: string, owner: OwnerLike) => {
  const [datasets, applications] = await Promise.all([
    mongo.datasets.find(ownedFragmentsFilter(type, id, owner)).toArray(),
    mongo.applications.find(ownedFragmentsFilter(type, id, owner)).toArray()
  ])
  return { datasets, applications }
}

/**
 * Validate that `fragment` may become a fragment of `partOf` for the session and return the parent
 * and the derived ACL. Used at creation and at attach. The parent must be readable by the caller
 * (404 otherwise, so that unreadable ids are not distinguishable from unknown ones).
 */
export const preparePartOf = async (resourceType: FragmentResourceType, fragment: FragmentLike, partOf: PartOf, sessionState: SessionState) => {
  const parent = await getParent(partOf)
  const parentType = partOfCollectionName(partOf.type)
  // a parent in the bin reads as missing (getParent stays raw: the purge needs it)
  if (!parent || parent.shelved || !permissions.can(parentType, parent as any, 'readDescription', sessionState)) {
    throw i18nHttpError(404, 'errors.fragments.unknownParent', { type: partOf.type, id: partOf.id })
  }
  // An application fragment's configuration declares the operations it grants, in application
  // context, on the parent's dataset fragments (applicationKeyPermissions, honoured by both the key
  // and the session proofs of application-key.ts). Whoever writes it must already manage the parent,
  // whose management the dataset fragments inherit: a mere reader of the parent could otherwise
  // declare read/write on them for themselves or for every holder of the parent's key.
  if (resourceType === 'applications' && partOf.type === 'application' && !permissions.can(parentType, parent as any, 'writeConfig', sessionState)) {
    throw i18nHttpError(403, 'errors.fragments.parentConfigPermission')
  }
  const nbFragments = fragment.id ? await countFragments(resourceTypeToPartOfType(resourceType), fragment.id) : 0
  const error = validatePartOf({ fragmentType: resourceType, fragment, partOf, parent: parent as any, nbFragments })
  if (error) throw i18nHttpError(400, error.key, error.params)
  return { parent, permissions: deriveFragmentPermissions(parent.permissions as Permission[] | undefined, parentType, resourceType, 'isMetaOnly' in parent && !!parent.isMetaOnly) }
}

/** the shape applyPartOfChange needs of the resource it re-parents — a dataset or an application */
export type FragmentResource = { id: string, owner: { type: string, id: string, department?: string }, partOf?: PartOf, permissions?: Permission[], integrity?: { active?: boolean } }

/**
 * Attach (partOf set) or detach (partOf null) an existing resource. Gated by PART_OF_CHANGE_OPERATIONS
 * (spec §3.5). Detach keeps the stored ACL as it is (spec §3.6).
 */
export const applyPartOfChange = async <T extends FragmentResource> (resourceType: FragmentResourceType, resource: T, partOf: PartOf | null, sessionState: SessionState, who?: WhoHint): Promise<T> => {
  if (!PART_OF_CHANGE_OPERATIONS[resourceType].every(op => permissions.can(resourceType, resource as any, op, sessionState))) {
    throw i18nHttpError(403, 'errors.fragments.attachPermission')
  }
  const update: { $set: Record<string, any>, $unset?: Record<string, any> } = { $set: { updatedAt: new Date().toISOString() } }
  // the attach was validated against this owner and this absence of parent: pin both in the write,
  // so a concurrent owner change or attach in between makes it fail instead of landing unchecked
  const filter: Record<string, any> = { id: resource.id }
  if (partOf) {
    if (resource.partOf) throw i18nHttpError(400, 'errors.fragments.alreadyFragment')
    const prepared = await preparePartOf(resourceType, resource, partOf, sessionState)
    Object.assign(filter, { 'owner.type': resource.owner.type, 'owner.id': resource.owner.id, 'owner.department': resource.owner.department ?? null, partOf: { $exists: false } })
    update.$set.partOf = partOf
    update.$set.permissions = prepared.permissions
  } else {
    if (!resource.partOf) return resource
    update.$unset = { partOf: true }
  }
  // a fragment has no completeness score: the worker rescores the dataset
  if (resourceType === 'datasets') update.$set._needsSearchIndex = true
  if (resourceType === 'datasets' && resource.integrity?.active) {
    // ACL and parentage are high forensic-value metadata writes, like PUT /permissions
    stampHistorize(update as any, { operation: 'update', origin: 'user', ...(who ? { who } : {}) })
  }
  // (branched rather than resolving a shared collection variable: a Collection<Dataset> | Collection<Application>
  // union is not callable, findOneAndUpdate's overloads don't unify across the two document types)
  const updated = resourceType === 'datasets'
    ? await mongo.datasets.findOneAndUpdate(filter, update as any, { returnDocument: 'after' })
    : await mongo.applications.findOneAndUpdate(filter, update as any, { returnDocument: 'after' })
  // racing delete (the parent's cascade, or a concurrent DELETE): the document is gone, so is the
  // parentage change. 404 rather than letting both call sites dereference null and 500
  if (!updated) {
    if (partOf && await collection(resourceTypeToPartOfType(resourceType)).countDocuments({ id: resource.id })) {
      throw i18nHttpError(409, 'errors.fragments.modifiedDuringAttach')
    }
    throw i18nHttpError(404, 'errors.fragments.deletedDuringAttach')
  }
  if (partOf) {
    // the parent may have changed owner (or become a fragment) between preparePartOf's read and the
    // write above: re-validate against its current state and undo the attach if it no longer holds
    const parent = await getParent(partOf)
    const error: FragmentRefusal | null = parent
      ? validatePartOf({ fragmentType: resourceType, fragment: resource, partOf, parent: parent as any, nbFragments: 0 })
      : { key: 'errors.fragments.parentDeleted' }
    if (error) {
      const revert = { $unset: { partOf: true }, $set: { permissions: resource.permissions ?? [], updatedAt: new Date().toISOString(), ...(resourceType === 'datasets' && { _needsSearchIndex: true }) } }
      if (resourceType === 'datasets' && resource.integrity?.active) {
        stampHistorize(revert as any, { operation: 'update', origin: 'user', ...(who ? { who } : {}) })
      }
      if (resourceType === 'datasets') await mongo.datasets.updateOne({ id: resource.id }, revert as any)
      else await mongo.applications.updateOne({ id: resource.id }, revert as any)
      // the reason is a message of its own, rendered in both languages as a locale-dependent param
      const reason = { en: i18nMessage(error.key, error.params ?? {}, 'en'), fr: i18nMessage(error.key, error.params ?? {}, 'fr') }
      throw i18nHttpError(409, 'errors.fragments.parentModifiedDuringAttach', { reason })
    }
  }
  if (resourceType === 'applications') {
    // findCallingApplication memoizes { id, partOf, permissions } for 30s and both application-context
    // proofs read partOf from it. Without this, a detached sub-application still resolves as a fragment
    // of its ex-parent for up to 30s — a fail-open window on every detach. The PATCH route returns
    // early for a partOf-only body (exactly what the UI sends), so patchApplication's own clear
    // never runs; clearing here covers every call site of this function.
    clearApplicationKeysCaches()
  }
  return updated as unknown as T
}

/** Recompute the derived ACL of every fragment of `parent` (spec §3.7). At most three updateMany. */
export const syncFragmentPermissions = async (parentType: FragmentResourceType, parent: { id: string, owner: OwnerLike, permissions?: Permission[], isMetaOnly?: boolean }) => {
  const type = resourceTypeToPartOfType(parentType)
  const filter = ownedFragmentsFilter(type, parent.id, parent.owner)
  const updatedAt = new Date().toISOString()
  const $set = { permissions: deriveFragmentPermissions(parent.permissions, parentType, 'datasets', parent.isMetaOnly), updatedAt }
  // `permissions` is integrity-covered metadata: an unstamped writer makes the fragment's next
  // integrity check report a metadata tamper breach for a legitimate system write. Split in two so
  // the stamp stays single-document atomic with the write it accounts for (the same posture as the
  // fragment's own attach/detach above and as PUT /permissions), rather than the two-phase
  // stampHistorizeMany the self-invalidating $pull/$unset propagations are forced into.
  // `propagation`, not `user`: the actor edited the PARENT's ACL, this write is its fan-out.
  await mongo.datasets.updateMany({ ...filter, 'integrity.active': { $ne: true } }, { $set })
  await mongo.datasets.updateMany(
    { ...filter, 'integrity.active': true },
    stampHistorize({ $set }, { operation: 'update', origin: 'propagation' }) as any
  )
  if (parentType === 'applications') {
    // applications have no integrity trail
    await mongo.applications.updateMany(filter, { $set: { permissions: deriveFragmentPermissions(parent.permissions, parentType, 'applications'), updatedAt } })
  }
}

/**
 * The fragments that follow their parent's owner change, once checked that each of them can be
 * transferred too — before anything is written, so that a refusal moves nothing.
 */
export const prepareFragmentsOwnerChange = async (parentType: PartOf['type'], parent: { id: string, owner: OwnerLike }, newOwner: AccountKeys, sessionState: SessionStateAuthenticated) => {
  const fragments = await findFragments(parentType, parent.id, parent.owner)
  // same refusal as on the dataset's own owner change: integrity anchors are owner-scoped
  const enrolled = fragments.datasets.find(dataset => dataset.integrity?.active)
  if (enrolled) throw i18nHttpError(400, 'errors.fragments.integrityOwnerChange', { title: String(enrolled.title) })
  if (fragments.datasets.length && !permissions.canDoForOwner(newOwner, 'datasets', 'post', sessionState, true)) {
    throw i18nHttpError(403, 'errors.fragments.ownerChangeDatasets')
  }
  if (fragments.applications.length && !permissions.canDoForOwner(newOwner, 'applications', 'post', sessionState, true)) {
    throw i18nHttpError(403, 'errors.fragments.ownerChangeApplications')
  }
  return fragments
}

/**
 * Transfer the fragments returned by prepareFragmentsOwnerChange, their ACL derived from the parent's
 * ACL after its own transfer. Called before the parent's own write: a failure in between leaves
 * fragments already with the new owner, which a retry of the parent's transfer no longer reaches
 * (ownedFragmentsFilter) and completes. The caller recomputes the storage totals.
 * Dynamic imports: datasets/service and applications/service both import this module.
 */
export const changeFragmentsOwner = async (ctx: { sessionState: SessionStateAuthenticated }, parentType: FragmentResourceType, fragments: Awaited<ReturnType<typeof findFragments>>, newOwner: OwnerLike, parentPermissions: Permission[], parentIsMetaOnly = false) => {
  if (fragments.datasets.length) {
    const { changeDatasetOwner } = await import('../datasets/service.ts')
    const derived = deriveFragmentPermissions(parentPermissions, parentType, 'datasets', parentIsMetaOnly)
    for (const dataset of fragments.datasets) await changeDatasetOwner(ctx, dataset, dataset, newOwner, derived)
  }
  if (fragments.applications.length) {
    const { changeApplicationOwner } = await import('../applications/service.ts')
    const derived = deriveFragmentPermissions(parentPermissions, parentType, 'applications')
    for (const application of fragments.applications) await changeApplicationOwner(ctx, application as any, newOwner, derived)
  }
}

/**
 * Delete every fragment of a parent through the full service deletes (journal, index, files, keys).
 * Dynamic imports: datasets/service and applications/service both import this module.
 */
export const deleteFragments = async (app: any, ctx: { sessionState?: SessionStateAuthenticated }, parentType: PartOf['type'], parentId: string, parentOwner: OwnerLike, opts: { notify?: boolean } = {}) => {
  const { datasets, applications } = await findFragments(parentType, parentId, parentOwner)
  if (datasets.length) {
    const { deleteDataset, mergeDraft } = await import('../datasets/service.ts')
    const { syncDataset: syncRemoteService } = await import('../remote-services/service.ts')
    for (const datasetFull of datasets) {
      const dataset = mergeDraft({ ...datasetFull })
      await deleteDataset(app, dataset)
      if (dataset.draftReason && datasetFull.status !== 'draft') await deleteDataset(app, datasetFull)
      await syncRemoteService({ ...datasetFull, masterData: null } as any)
    }
    // safety net mirroring the DELETE /:datasetId route (spec §6): deleteDataset only recomputes
    // the owner's cached total for a non-virtual, non-draft dataset, so a draft-only fragment would
    // otherwise leave it stale. Once for the whole batch, not per fragment.
    // This call is genuinely redundant on the dataset-parent path (that route's own DELETE handler
    // ends with an unconditional updateTotalStorage on the same owner), but it is the ONLY recompute
    // on the application-parent path: applications/service.ts's deleteApplication has no trailing
    // recompute of its own. Keeping it here makes deleteFragments self-consistent regardless of
    // which router calls it — do not remove it as apparent dead weight on the dataset path.
    const parent = await getParent({ type: parentType, id: parentId } as PartOf)
    if (parent) {
      const { updateTotalStorage } = await import('../datasets/utils/storage.ts')
      await updateTotalStorage(parent.owner as any)
    }
  }
  if (applications.length) {
    const { deleteApplication } = await import('../applications/service.ts')
    for (const application of applications) await deleteApplication(ctx, application as any, opts)
  }
}
