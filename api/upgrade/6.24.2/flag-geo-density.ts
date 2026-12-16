import type { UpgradeScript } from '@data-fair/lib-node/upgrade-scripts.js'

// The geographic density is computed at finalize (docs/architecture/map-tiles.md, "Density and prepared
// tiles"). The datasets finalized before only get flagged here: the computeGeoDensity drain computes them
// in the background, one at a time, so this script writes flags only and never delays the startup.
const upgradeScript: UpgradeScript = {
  description: 'Flag the geolocated datasets without geographic density for the background backfill',
  async exec (db, debug) {
    const res = await db.collection('datasets').updateMany(
      { status: 'finalized', 'bbox.0': { $exists: true }, _geoDensity: { $exists: false } },
      { $set: { _needsGeoDensity: true } }
    )
    debug(`${res.modifiedCount} datasets flagged for the geographic density backfill`)
  }
}

export default upgradeScript
