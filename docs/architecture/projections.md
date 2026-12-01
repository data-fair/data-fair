# Projections

## Where they apply

A dataset can declare the coordinate reference system (CRS) of its data in `dataset.projection`
(`{ code, title }`). It is used in two places, both converting to WGS 84 with proj4js:

- X/Y columns (`coordX`/`coordY` concepts) and projected-geometry columns of any dataset, REST
  included, in `api/src/datasets/utils/geo.ts`,
- GeoJSON files, whose `crs` member is looked up with `findProjection` in
  `api/src/workers/files-processor/analyze-geojson.ts` (it accepts `EPSG:n`, the `urn:ogc:def:crs`
  and `opengis.net/def/crs` forms, and `OGC:1.3:CRS84` as an alias of `EPSG:4326`).

X/Y and GeoJSON coordinates are read easting first, whatever axis order the EPSG definition declares.

Shapefile, MapInfo and GPX files are reprojected by ogr2ogr (`-t_srs EPSG:4326`, full PROJ) in
`normalize.ts`: they do not use the registry.

A projection code written on a dataset must be in the registry (`assertKnownProjection`).

## The registry

The registry is two generated files, never edited by hand:

- `api/contract/projections-index.json` maps `EPSG:code` to `{ title, aliases? }`, with what produced
  it (`epsgVersion`, `projVersion`, `grids`). It serves lookups and search (`getProjection`,
  `findProjection`, `searchProjections`, `getRegistryVersion`).
- `api/contract/projections-proj4.json` maps `EPSG:code` to its proj4 definition, needed only to
  convert coordinates (`getProj4`).

`api/src/projections/registry.ts` reads each file on first use, not at import: the api process
loads the index at startup (the check of `DEFAULT_PROJECTIONS`, about 0.6 MB of heap), the
definitions (about 0.7 MB) are read only by a process that converts coordinates, and a worker
thread indexing datasets without projection reads neither. A single file read at import cost
1.4 MB in every process and worker thread importing the geometry code.

`api/scripts/generate-projections.ts` lists the non-deprecated EPSG projected and geographic 2D CRSs
of PROJ and keeps those that proj4js converts to WGS 84 within 5 m of what PROJ does. A CRS is dropped, among others, when it:

- needs a grid (`+nadgrids` other than `@null`, `+geoidgrids`): proj4js cannot read grid files,
- has no `+towgs84` and no datum compatible with WGS 84 (no usable datum shift),
- has no PROJ transformation to WGS 84 accurate to 5 m or better (unknown accuracy is refused). With
  `+towgs84`, the rated operation is the PROJ one doing the same Helmert, with no grid,
- fails the round trip: 5 points of its area of use are projected by PROJ, back by proj4js, and the
  difference must stay under 5 m.

The script prints the number of dropped CRSs by reason. The committed files (EPSG v11.004, PROJ 9.4.0)
keep 3913 CRSs.

## Regenerating

The PROJ command line tools (`projinfo`, `cs2cs`) are required: `node api/scripts/generate-projections.ts`
(about 70 s). Run it when the EPSG database moves (a new PROJ release).

The output depends on the PROJ version and on the grids installed, because `cs2cs` uses them to rate
operations. The index records what produced it: `epsgVersion`, `projVersion` and `grids` (sorted names
of the grid files in the PROJ search paths; for example `BETA2007.gsb`, `CHENYX06.gsb` and
`ntf_r93.gsb` on the machine that generated the committed files). The script forces `PROJ_NETWORK=OFF`
so that remote grids never change a result.

To reproduce the files exactly, run with that PROJ version and that grid set; a container image of that
PROJ version is the simplest way. On another machine the kept set may differ slightly. After
regenerating:

1. compare `projVersion` and `grids` with the previous index, and review the diff of the kept codes:
   explain every removal of a code a deployment may use,
2. run `tests/features/projections/registry.unit.spec.ts`: it checks reference codes, exclusions and
   a known conversion.

## Two levels of selection

- `DEFAULT_PROJECTIONS` (config `defaultProjections`): the codes offered by the dataset editor when an
  organization has not chosen. A code unknown to the registry fails the startup
  (`assertDefaultProjections` at the start of `run()` in `api/src/app.js`: not in `api/src/config.ts`, which
  the ui build bundles without the registry).
- The `projections` setting of an organization (`api/src/settings/`): its own list of codes, checked
  against the registry when written. `GET /settings/:type/:id/projections` returns it, or the default
  when empty, to any authenticated session. It is edited in `ui/src/components/settings/settings-projections.vue`.

`GET /api/v1/projections` serves the default list, or a search over the whole registry with `q`.

Both levels only shape what the editor proposes. They restrict nothing: a dataset can keep or receive
any registry code (the dataset editor adds the current one to its list), and existing datasets are
never affected by a change of selection.
