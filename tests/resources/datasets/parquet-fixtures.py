# Generates the parquet test fixtures: python3 tests/resources/datasets/parquet-fixtures.py (needs pyarrow)
import datetime
import json
import math
import os
import struct
import pyarrow as pa
import pyarrow.parquet as pq

out_dir = os.path.dirname(os.path.abspath(__file__))
paris = datetime.timezone(datetime.timedelta(hours=1))

pq.write_table(pa.table({
  'code': pa.array(['01001', '02002', '75056']),
  'entier': pa.array([1, 2, 3], pa.int64()),
  'nombre': pa.array([1.0, 2.5, math.nan]),
  'actif': pa.array([True, False, None]),
  'jour': pa.array([datetime.date(2024, 1, 31), datetime.date(2024, 2, 1), None]),
  'horodatage': pa.array([datetime.datetime(2024, 1, 31, 10, 30, tzinfo=paris), None, datetime.datetime(2024, 7, 1, 8, 0, tzinfo=paris)], pa.timestamp('ms', tz='Europe/Paris')),
  'tags': pa.array([['a', 'b'], [], None], pa.list_(pa.string())),
  'objet': pa.array([{'x': 1, 'y': 'un'}, None, {'x': 3, 'y': 'trois'}]),
  'Libellé': pa.array(['premier', 'deuxième', None]),
}), os.path.join(out_dir, 'types.parquet'), compression='zstd')

# a list item containing the multi-valued separator
pq.write_table(pa.table({
  'tags': pa.array([['a', 'b;c']], pa.list_(pa.string())),
  'nombres': pa.array([[1, 2]], pa.list_(pa.int64())),
}), os.path.join(out_dir, 'list-separator.parquet'))

# GeoParquet: WKB geometries declared by the "geo" metadata, in the default crs and in Lambert 93
def wkb_point(x, y):
  return struct.pack('<BIdd', 1, 1, x, y)

def wkb_polygon(ring):
  return struct.pack('<BIII', 1, 3, 1, len(ring)) + b''.join(struct.pack('<dd', x, y) for x, y in ring)

def write_geoparquet(columns, geometries, crs, file_name):
  column_meta = {'encoding': 'WKB', 'geometry_types': []}
  if crs:
    column_meta['crs'] = crs
  table = pa.table({**columns, 'geometry': pa.array(geometries, pa.binary())})
  geo = {'version': '1.1.0', 'primary_column': 'geometry', 'columns': {'geometry': column_meta}}
  pq.write_table(table.replace_schema_metadata({b'geo': json.dumps(geo).encode()}), os.path.join(out_dir, file_name))

write_geoparquet(
  {'code': pa.array(['75056', '01004', '00000'])},
  [wkb_point(2.35, 48.85), wkb_polygon([(5, 45), (6, 45), (6, 46), (5, 45)]), None],
  None,
  'geo.parquet'
)
write_geoparquet(
  {'code': pa.array(['75056'])},
  [wkb_point(652000, 6862000)],
  {'id': {'authority': 'EPSG', 'code': 2154}, 'name': 'RGF93 v1 / Lambert-93'},
  'geo-lambert93.parquet'
)
