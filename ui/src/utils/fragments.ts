type PartOf = { type: 'dataset' | 'application', id: string }

// shared with the API, which resolves the configuration schemas of the applications for their pickers
export { pickerPartOf } from '@data-fair/data-fair-shared/application-config-schema.ts'

export type ReferencingResource = { type: PartOf['type'], id: string, title?: string, partOf?: PartOf }

/**
 * The resources referencing a fragment from outside its family: neither its parent nor one of its
 * siblings (an application fragment may use a dataset fragment of the same parent). The API never
 * checks these references (the parent link is deliberately weak), but such a user is broken by the
 * fragment's derived ACL (its readers get nothing on the fragment) and by its deletion with the parent.
 */
export const foreignReferences = (partOf: PartOf, refs: ReferencingResource[]) => {
  const inFamily = (ref: ReferencingResource) =>
    (ref.type === partOf.type && ref.id === partOf.id) ||
    (ref.partOf?.type === partOf.type && ref.partOf.id === partOf.id)
  return refs.filter(ref => !inFamily(ref))
}
