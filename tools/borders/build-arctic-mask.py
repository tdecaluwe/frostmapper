#!/usr/bin/env python3
"""Build the Arctic clip mask from the project's national maritime dataset.

    npm pack @geo-maps/countries-maritime-10m@0.6.0
    tar xzf geo-maps-countries-maritime-10m-0.6.0.tgz
    python3 tools/borders/build-arctic-mask.py package/map.geo.json data/arctic/mask.geojson

Requires GDAL's Python bindings with GEOS support.
"""
import argparse
import json

from osgeo import ogr


COUNTRIES = {'CAN', 'GRL', 'NOR', 'RUS', 'SJM'}


def build_mask(source):
    cap = ogr.CreateGeometryFromWkt(
        'POLYGON ((-180 80, 180 80, 180 90, -180 90, -180 80))'
    )
    exclusions = ogr.Geometry(ogr.wkbMultiPolygon)
    found = set()
    for feature in source.GetLayer():
        country = feature.GetField('A3')
        if country not in COUNTRIES:
            continue
        found.add(country)
        coastal_zone = cap.Intersection(feature.GetGeometryRef())
        if coastal_zone.GetGeometryName() == 'POLYGON':
            if not coastal_zone.IsEmpty():
                exclusions.AddGeometry(coastal_zone)
        else:
            for part in coastal_zone:
                if part.GetGeometryName() == 'POLYGON':
                    exclusions.AddGeometry(part)

    if missing := COUNTRIES - found:
        raise ValueError(f'Missing maritime boundaries: {", ".join(sorted(missing))}')
    # Union before subtraction to account for overlap (including Norway and Svalbard).
    mask = cap.Difference(exclusions.UnionCascaded())
    if mask.IsEmpty() or not mask.IsValid():
        raise ValueError('Invalid Arctic mask')
    # Sample the latitude boundary so it follows the parallel when reprojected.
    mask.Segmentize(1)
    return json.loads(mask.ExportToJson())


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source')
    parser.add_argument('output')
    args = parser.parse_args()
    ogr.UseExceptions()
    geometry = build_mask(ogr.Open(args.source))
    feature = {'type': 'Feature', 'properties': {}, 'geometry': geometry}
    with open(args.output, 'w', encoding='utf-8') as output:
        json.dump({'type': 'FeatureCollection', 'features': [feature]}, output, separators=(',', ':'))
        output.write('\n')


if __name__ == '__main__':
    main()
