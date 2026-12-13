// Recompute the indexed volume of the virtual datasets built on the data of other accounts, and
// list those whose direct child of another account does not have "Virtual datasets creation".
// Dry run by default: prints the change of indexed volume per owner. Pass --apply to store it.
//   node api/scripts/virtual-datasets-storage.ts [--apply]

import mongo from '#mongo'
import es from '#es'
import { storage, updateStorage } from '../src/datasets/utils/storage.ts'
import { sameAccount } from '../src/datasets/utils/virtual.ts'
import { notShelved } from '../src/bin/operations.ts'

const apply = process.argv.includes('--apply')

async function main () {
  await mongo.connect()
  await es.connect()

  const owners = new Map<string, { name?: string, before: number, after: number }>()
  const closedChildren: string[] = []
  const failures: string[] = []
  let changed = 0

  for await (const dataset of mongo.datasets.find({ isVirtual: true, draftReason: { $exists: false }, ...notShelved })) {
    const children = await mongo.datasets.find({ id: { $in: dataset.virtual?.children ?? [] } }, { projection: { id: 1, owner: 1, masterData: 1 } }).toArray()
    for (const child of children) {
      if (!sameAccount(child.owner, dataset.owner) && !child.masterData?.virtualDatasets?.active) {
        closedChildren.push(`${dataset.id} (${dataset.owner.type}:${dataset.owner.id} ${dataset.owner.name}) -> ${child.id} (${child.owner.type}:${child.owner.id} ${child.owner.name})`)
      }
    }

    let after: number
    try {
      after = (await storage(dataset as any)).indexed.size
    } catch (err: any) {
      failures.push(`${dataset.id}: ${err.message}`)
      continue
    }
    const before = dataset.storage?.indexed?.size ?? 0
    if (before === after) continue
    changed++
    const key = `${dataset.owner.type}:${dataset.owner.id}`
    const owner = owners.get(key) ?? { name: dataset.owner.name, before: 0, after: 0 }
    owner.before += before
    owner.after += after
    owners.set(key, owner)
    if (apply) await updateStorage(dataset as any)
  }

  console.log(`${changed} virtual datasets with a changed indexed volume${apply ? ' (stored)' : ' (dry run, pass --apply to store)'}`)
  for (const [key, owner] of owners) {
    console.log(`  ${key} ${owner.name ?? ''}: ${owner.before} -> ${owner.after} bytes`)
  }
  console.log(`\n${closedChildren.length} direct children of another account without "Virtual datasets creation"`)
  for (const line of closedChildren) console.log('  ' + line)
  if (failures.length) {
    console.log(`\n${failures.length} virtual datasets whose volume could not be computed`)
    for (const line of failures) console.log('  ' + line)
  }
}

main().then(() => process.exit(), err => {
  console.error(err)
  process.exit(-1)
})
