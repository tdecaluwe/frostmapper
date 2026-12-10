#!/usr/bin/env python3
"""Build the Antarctic clip mask from the SCAR ADD coastline polygons.

    python3 tools/borders/build-antarctic-mask.py add_coastline_med_res_polygon_v7_13.gpkg data/antarctica/mask.geojson

Requires GDAL's Python bindings with GEOS support. Source and output use EPSG:3031.
"""
import argparse
import json

from osgeo import ogr


BUFFER_METRES = 12 * 1852
COASTLINE_TOLERANCE_METRES = 100


def build_mask(source):
    coastline = source.GetLayer()
    if coastline.GetSpatialRef().GetAuthorityCode(None) != '3031':
        raise ValueError('Expected SCAR coastline data in EPSG:3031')
    coastline.SetAttributeFilter("surface = 'land'")
    buffered_land = ogr.Geometry(ogr.wkbMultiPolygon)
    for feature in coastline:
        geometry = feature.GetGeometryRef()
        if geometry.IsEmpty():
            continue
        land = geometry.SimplifyPreserveTopology(COASTLINE_TOLERANCE_METRES)
        buffered = land.Buffer(BUFFER_METRES, 12)
        for polygon in ogr.ForceToMultiPolygon(buffered):
            buffered_land.AddGeometry(polygon)
    if buffered_land.IsEmpty():
        raise ValueError('No land polygons in coastline data')
    mask = buffered_land.UnionCascaded().SimplifyPreserveTopology(COASTLINE_TOLERANCE_METRES)
    if mask.IsEmpty() or not mask.IsValid():
        raise ValueError('Invalid Antarctic mask')
    return json.loads(mask.ExportToJson(options=['COORDINATE_PRECISION=0']))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source')
    parser.add_argument('output')
    args = parser.parse_args()
    ogr.UseExceptions()
    geometry = build_mask(ogr.Open(args.source))
    feature = {'type': 'Feature', 'properties': {'buffer_metres': BUFFER_METRES}, 'geometry': geometry}
    crs = {'type': 'name', 'properties': {'name': 'urn:ogc:def:crs:EPSG::3031'}}
    with open(args.output, 'w', encoding='utf-8') as output:
        json.dump({'type': 'FeatureCollection', 'crs': crs, 'features': [feature]}, output, separators=(',', ':'))
        output.write('\n')


if __name__ == '__main__':
    main()
