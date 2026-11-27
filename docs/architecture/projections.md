# Projections

## Where they apply

A dataset can declare the coordinate reference system (CRS) of its data in `dataset.projection`
(`{ code, title }`). It is used in two places, both converting to WGS 84 with proj4js:

- coordinate columns (latitude/longitude fields read as X/Y) in `api/src/datasets/utils/geo.ts`,
- GeoJSON files, whose `crs` member is looked up with `findProjection` in
  `api/src/workers/files-processor/analyze-geojson.ts` (it accepts `EPSG:n`, the `urn:ogc:def:crs`
  and `opengis.net/def/crs` forms, and `OGC:1.3:CRS84` as an alias of `EPSG:4326`).

Shapefile, MapInfo and GPX files are reprojected by ogr2ogr (`-t_srs EPSG:4326`, full PROJ) in
`normalize.ts`: they do not use the registry.

A projection code written on a dataset must be in the registry (`assertKnownProjection`).

## The registry

`api/contract/projections-registry.json` maps `EPSG:code` to `{ title, proj4, aliases? }`, with the
EPSG version it comes from. `api/src/projections/registry.ts` loads it (`getProjection`,
`findProjection`, `searchProjections`). It is generated, never edited by hand.

`api/scripts/generate-projections.ts` lists the non-deprecated EPSG projected and geographic 2D CRSs
of PROJ and keeps those that proj4js converts to WGS 84 within 5 m of what PROJ does. A CRS is dropped
when it:

- needs a grid (`+nadgrids` other than `@null`, `+geoidgrids`): proj4js cannot read grid files,
- has no `+towgs84` and no datum compatible with WGS 84 (no usable datum shift),
- has no PROJ transformation to WGS 84 accurate to 5 m or better (unknown accuracy is refused). With
  `+towgs84`, the rated operation is the PROJ one doing the same Helmert, with no grid,
- fails the round trip: 5 points of its area of use are projected by PROJ, back by proj4js, and the
  difference must stay under 5 m.

The last run (EPSG 11.004) kept 3913 CRSs. The script prints the count of dropped CRSs by reason.

## Regenerating

The PROJ command line tools (`projinfo`, `cs2cs`) are required: `node api/scripts/generate-projections.ts`
(about 70 s). Run it when the EPSG database moves (a new PROJ release).

The output depends on the local PROJ version and on the grids installed: `cs2cs` uses them, so a
machine with other grids (here BETA2007, CHENYX06 and ntf_r93 are under `/usr/share/proj`) can keep a
slightly different set. To regenerate reproducibly:

1. note the PROJ version and EPSG version (the latter is written in the JSON),
2. review the diff of kept and dropped codes, and explain every removal of a code a deployment may
   use,
3. run `tests/features/projections/registry.unit.spec.ts`: it checks reference codes, exclusions and
   a known conversion.

## Two levels of selection

- `DEFAULT_PROJECTIONS` (config `defaultProjections`): the codes offered by the dataset editor when an
  organization has not chosen. A code unknown to the registry fails the startup
  (`assertDefaultProjections` in `api/src/config.ts`).
- The `projections` setting of an organization (`api/src/settings/`): its own list of codes, checked
  against the registry when written. `GET /settings/:type/:id/projections` returns it, or the default
  when empty (members only). It is edited in `ui/src/components/settings/settings-projections.vue`.

`GET /api/v1/projections` serves the default list, or a search over the whole registry with `q`.

Both levels only shape what the editor proposes. They restrict nothing: a dataset can keep or receive
any registry code (the dataset editor adds the current one to its list), and existing datasets are
never affected by a change of selection.
