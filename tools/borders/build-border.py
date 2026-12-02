#!/usr/bin/env python3
"""Build a national clip border (land plus territorial sea) for data/<cc>.geojson.

Source: @geo-maps/countries-maritime-10m 0.6.0 (simonepri/geo-maps, derived from
OpenStreetMap, ODbL 1.0), the same file data/fr.geojson was taken from. The
`countries-land-10m` package of the same release is the land-only variant.

    npm pack @geo-maps/countries-maritime-10m@0.6.0 && tar xzf geo-maps-*.tgz
    python3 tools/borders/build-border.py package/map.geo.json NOR \
        'https://cache.kartverket.no/v1/wmts/1.0.0/topo/default/webmercator/{z}/{y}/{x}.png' \
        data/no.geojson
    python3 tools/borders/build-border.py package/map.geo.json BEL \
        'https://cartoweb.wmts.ngi.be/1.0.0/topo/default/3857/{z}/{y}/{x}.png' \
        data/be.geojson --probe-zoom 10

The country's feature is used as is, rounded to 4 decimals (about 10 m) like
fr.geojson, except that polygon components the provider does not serve at all
are dropped: a component is kept only when one of the provider's tiles at
--probe-zoom over it has an opaque pixel. Standard library only.
"""
import argparse, io, json, math, os, time, urllib.request, zlib, struct


def png_has_opaque_pixel(data):
    """True if a PNG has any pixel with non-zero alpha (or no alpha channel)."""
    pos, chunks, header = 8, [], None
    while pos < len(data):
        length, kind = struct.unpack('>I4s', data[pos:pos + 8])
        body = data[pos + 8:pos + 8 + length]
        if kind == b'IHDR': header = struct.unpack('>IIBBBBB', body)
        elif kind == b'IDAT': chunks.append(body)
        elif kind == b'tRNS': trns = body
        pos += 12 + length
    width, height, depth, color, *_ = header
    if color in (0, 2) and 'trns' not in locals(): return True
    raw = zlib.decompress(b''.join(chunks))
    if color == 6 and depth == 8:  # RGBA: unfilter rows and look at alpha
        stride, prev, out = width * 4, bytearray(width * 4), False
        for row in range(height):
            f, line = raw[row * (stride + 1)], bytearray(raw[row * (stride + 1) + 1:(row + 1) * (stride + 1)])
            for i in range(stride):
                a = line[i - 4] if i >= 4 else 0; b = prev[i]; c = prev[i - 4] if i >= 4 else 0
                if f == 1: line[i] = (line[i] + a) & 255
                elif f == 2: line[i] = (line[i] + b) & 255
                elif f == 3: line[i] = (line[i] + (a + b) // 2) & 255
                elif f == 4:
                    p = a + b - c; pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
                    line[i] = (line[i] + (a if pa <= pb and pa <= pc else b if pb <= pc else c)) & 255
            if any(line[3::4]): return True
            prev = line
        return False
    # Other formats (palette, 16-bit): treat as served unless every palette
    # alpha is zero.
    return 'trns' not in locals() or any(locals()['trns'])


def tiles_over(ring, z):
    n = 2 ** z
    def xy(lon, lat):
        lat = max(-85.05, min(85.05, lat))
        return int((lon + 180) / 360 * n), int((1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n)
    xs, ys = zip(*(xy(*p) for p in ring))
    return [(x, y) for x in range(min(xs), max(xs) + 1) for y in range(min(ys), max(ys) + 1)]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('source'); ap.add_argument('a3'); ap.add_argument('tile_url'); ap.add_argument('output')
    ap.add_argument('--probe-zoom', type=int, default=6)
    a = ap.parse_args()

    feature = next(f for f in json.load(open(a.source))['features'] if f['properties'].get('A3') == a.a3)
    g = feature['geometry']
    polygons = g['coordinates'] if g['type'] == 'MultiPolygon' else [g['coordinates']]
    features = []
    for polygon in polygons:
        served = False
        for x, y in tiles_over(polygon[0], a.probe_zoom):
            data = urllib.request.urlopen(a.tile_url.format(z=a.probe_zoom, x=x, y=y), timeout=60).read()
            time.sleep(0.2)
            if png_has_opaque_pixel(data):
                served = True
                break
        lon = sum(p[0] for p in polygon[0]) / len(polygon[0]); lat = sum(p[1] for p in polygon[0]) / len(polygon[0])
        print(f'component near {lon:.2f},{lat:.2f}: {"kept" if served else "dropped, provider serves no tiles"}')
        if not served:
            continue
        # One Polygon feature per ring, like fr.geojson: the clip and the coverage
        # index combine all rings with the even-odd rule.
        for ring in polygon:
            out = []
            for x, y in ring:
                p = [round(x, 4), round(y, 4)]
                if not out or p != out[-1]:
                    out.append(p)
            features.append({'type': 'Feature', 'properties': {}, 'geometry': {'type': 'Polygon', 'coordinates': [out]}})
    with open(a.output, 'w') as f:
        json.dump({'type': 'FeatureCollection', 'features': features}, f, separators=(',', ':'))
    print(f'{a.output}: {len(features)} rings, {sum(len(f["geometry"]["coordinates"][0]) for f in features)} points, {os.path.getsize(a.output)} bytes')


if __name__ == '__main__':
    main()
