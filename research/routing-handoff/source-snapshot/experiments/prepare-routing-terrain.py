"""Read a single-zoom Terrarium PMTiles extract and save a local metric DEM grid."""
import argparse
import gzip
import io
import json
import math
import struct
from functools import lru_cache
from pathlib import Path

import numpy as np
from PIL import Image


def tile_id(z, x, y):
    value = (4**z - 1) // 3
    for bit in range(z - 1, -1, -1):
        span = 1 << bit
        rx, ry = x & span, y & span
        value += ((3 * rx) ^ ry) * span
        if not ry:
            x, y = (span - 1 - y, span - 1 - x) if rx else (y, x)
    return value


def directory(data):
    stream = iter(data)

    def varint():
        value = 0
        for shift in range(0, 56, 7):
            byte = next(stream)
            value |= (byte & 127) << shift
            if byte < 128:
                return value
        raise ValueError("Invalid PMTiles varint")

    count = varint()
    ids = np.cumsum([varint() for _ in range(count)]).tolist()
    runs = [varint() for _ in ids]
    lengths = [varint() for _ in ids]
    offsets = []
    for i, _ in enumerate(ids):
        value = varint()
        offsets.append(value - 1 if value else offsets[-1] + lengths[i - 1])
    return list(zip(ids, runs, lengths, offsets))


def extract(input_path, output_path, width_km, spacing):
    with open(input_path, "rb") as source:
        def read(offset, count):
            source.seek(offset)
            data = source.read(count)
            if len(data) != count:
                raise ValueError("Truncated PMTiles file")
            return data

        header = read(0, 127)
        if header[:8] != b"PMTiles\x03" or header[100] != header[101]:
            raise ValueError("Expected a single-zoom PMTiles v3 archive")
        root_offset, root_size = struct.unpack_from("<QQ", header, 8)
        leaf_offset = struct.unpack_from("<Q", header, 40)[0]
        data_offset = struct.unpack_from("<Q", header, 56)[0]
        z = header[100]
        bbox = np.array(struct.unpack_from("<iiii", header, 102)) / 1e7

        def read_directory(offset, length):
            data = read(offset, length)
            if header[97] == 2:
                data = gzip.decompress(data)
            elif header[97] != 1:
                raise ValueError("Unsupported PMTiles directory compression")
            return directory(data)

        lookup = {}
        for ident, count, size, offset in read_directory(root_offset, root_size):
            records = [(ident, count, size, offset)] if count else read_directory(leaf_offset + offset, size)
            for ident, run, size, offset in records:
                for key in range(ident, ident + run):
                    lookup[key] = data_offset + offset, size

        @lru_cache(maxsize=256)
        def tile(x, y):
            key = tile_id(z, x, y)
            if key not in lookup:
                raise ValueError(f"Missing source tile {z}/{x}/{y}")
            with Image.open(io.BytesIO(read(*lookup[key]))) as image:
                rgb = np.array(image.convert("RGB"), dtype=np.float32)
            return rgb[:, :, 0] * 256 + rgb[:, :, 1] + rgb[:, :, 2] / 256 - 32768

        first_data = next(iter(lookup.values()))
        with Image.open(io.BytesIO(read(*first_data))) as image:
            tile_width = image.width
        lon, lat = (bbox[:2] + bbox[2:]) / 2
        size = tile_width * 2**z
        center_x = (lon / 360 + .5) * size - .5
        center_y = (1 - math.asinh(math.tan(math.radians(lat))) / math.pi) * size / 2 - .5
        # Use the southern edge's scale so no point exceeds the requested ground spacing.
        south = lat - width_km * 500 / 111_195
        mercator_spacing = spacing / math.cos(math.radians(south))
        pixel_step = mercator_spacing / (2 * math.pi * 6378137 / size)
        count = round(width_km * 1000 / spacing) + 1
        relative = (np.arange(count) - (count - 1) / 2) * pixel_step
        px, py = relative + center_x, relative + center_y
        x0, y0 = np.floor(px).astype(int), np.floor(py).astype(int)
        fx, fy = px - x0, py - y0
        raster = np.lib.format.open_memmap(output_path, mode="w+", dtype=np.float32, shape=(count, count))
        for ty in np.unique(y0 // tile_width):
            jj = np.flatnonzero(y0 // tile_width == ty)
            for tx in np.unique(x0 // tile_width):
                ii = np.flatnonzero(x0 // tile_width == tx)
                values = np.zeros((jj.size, ii.size), dtype=np.float64)
                for dy, wy in ((0, 1 - fy[jj]), (1, fy[jj])):
                    yy = y0[jj] + dy
                    for dx, wx in ((0, 1 - fx[ii]), (1, fx[ii])):
                        xx = x0[ii] + dx
                        for yi in np.unique(yy // tile_width):
                            a = np.flatnonzero(yy // tile_width == yi)
                            for xi in np.unique(xx // tile_width):
                                b = np.flatnonzero(xx // tile_width == xi)
                                values[np.ix_(a, b)] += (tile(int(xi), int(yi))[np.ix_(yy[a] % tile_width, xx[b] % tile_width)]
                                                         * wy[a, None] * wx[None, b])
                raster[np.ix_(jj, ii)] = values
        raster.flush()
    metadata = {"count": count, "spacing_m": spacing, "source_zoom": z, "source_tile_pixels": tile_width,
                "mercator_spacing_m": mercator_spacing, "center_lon": lon, "center_lat": lat}
    Path(str(output_path) + ".json").write_text(json.dumps(metadata) + "\n")
    print(json.dumps(metadata))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("archive", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--width-km", type=float, default=50)
    parser.add_argument("--spacing", type=float, default=8)
    args = parser.parse_args()
    extract(args.archive, args.output, args.width_km, args.spacing)
