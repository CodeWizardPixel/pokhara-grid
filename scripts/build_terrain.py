"""Build the Pokhara terrain mesh and its clipped classification texture."""

import argparse
import io
import json
import math
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.request import urlopen

import numpy as np
from PIL import Image, ImageChops, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parents[1]
TILE_SIZE = 256
ZOOM = 12
WORLD_SIZE = TILE_SIZE * 2**ZOOM
TILE_URL = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium"
TERRAIN_MARGIN = 8.0
CLASSES = {
    1: {"name": "Плотная городская", "color": "#c23959"},
    2: {"name": "Городская", "color": "#bc6bce"},
    3: {"name": "Пригородная", "color": "#df8739"},
    4: {"name": "Открытая", "color": "#66968a"},
}
# The reviewed BCR/FAR values use the original floor counts. The final class
# decisions follow table 17; the borderline cell 906 stays suburban.
CORRECTIONS = {
    905: (1290, 3),
    906: (1270, 3),
    941: (1570, 3),
    1097: (2380, 3),
    1439: (1350, 3),
}


def world_pixel(lon, lat):
    sine = math.sin(math.radians(lat))
    return (
        WORLD_SIZE * (lon + 180) / 360,
        WORLD_SIZE * (0.5 - math.log((1 + sine) / (1 - sine)) / (4 * math.pi)),
    )


def read_cells():
    source = (ROOT / "dist/data/grid.js").read_text(encoding="utf-8")
    features = json.loads(source.split("=", 1)[1].strip().removesuffix(";"))["features"]
    cells = []
    for feature in features:
        info = feature["properties"]
        cell_id = feature["id"]
        coordinates = feature["geometry"]["coordinates"]
        if feature["geometry"]["type"] == "Polygon":
            coordinates = [coordinates]
        polygons = [
            [[world_pixel(*point) for point in ring] for ring in polygon]
            for polygon in coordinates
        ]
        bcr, class_id = info["bcr"], info["cls"]
        if cell_id in CORRECTIONS:
            added_area, class_id = CORRECTIONS[cell_id]
            bcr += added_area / (info["area_km2"] * 1_000_000)
        cells.append(
            {
                "id": cell_id,
                "classId": class_id,
                "area": info["area_km2"],
                "bcr": bcr,
                "floors": info["floors"],
                "far": bcr * info["floors"],
                "center": world_pixel(info["lon"], info["lat"]),
                "polygons": polygons,
            }
        )
    return cells


def tile(xy, cache):
    x, y = xy
    path = cache / f"{ZOOM}-{x}-{y}.png"
    if path.exists():
        data = path.read_bytes()
    else:
        with urlopen(f"{TILE_URL}/{ZOOM}/{x}/{y}.png", timeout=30) as response:
            data = response.read()
        path.write_bytes(data)
    rgb = np.asarray(Image.open(io.BytesIO(data)).convert("RGB"), dtype=np.float32)
    return rgb[:, :, 0] * 256 + rgb[:, :, 1] + rgb[:, :, 2] / 256 - 32768


def terrain_heights(west, north, east, south, columns, rows, cache):
    tile_west, tile_north = (math.floor(value / TILE_SIZE) for value in (west - 1, north - 1))
    tile_east, tile_south = (math.floor(value / TILE_SIZE) for value in (east + 1, south + 1))
    coords = [(x, y) for y in range(tile_north, tile_south + 1) for x in range(tile_west, tile_east + 1)]
    mosaic = np.empty(((tile_south - tile_north + 1) * TILE_SIZE, (tile_east - tile_west + 1) * TILE_SIZE), dtype=np.float32)

    with ThreadPoolExecutor(max_workers=8) as pool:
        for (x, y), dem in zip(coords, pool.map(lambda xy: tile(xy, cache), coords)):
            row = (y - tile_north) * TILE_SIZE
            col = (x - tile_west) * TILE_SIZE
            mosaic[row : row + TILE_SIZE, col : col + TILE_SIZE] = dem

    # Terrarium elevation samples are at the centres of image pixels.
    xs = np.linspace(west, east, columns) - tile_west * TILE_SIZE - 0.5
    ys = np.linspace(north, south, rows) - tile_north * TILE_SIZE - 0.5
    x0, y0 = np.floor(xs).astype(int), np.floor(ys).astype(int)
    x_weight = (xs - x0)[None, :]
    y_weight = (ys - y0)[:, None]
    north_height = mosaic[np.ix_(y0, x0)] * (1 - x_weight) + mosaic[np.ix_(y0, x0 + 1)] * x_weight
    south_height = mosaic[np.ix_(y0 + 1, x0)] * (1 - x_weight) + mosaic[np.ix_(y0 + 1, x0 + 1)] * x_weight
    return np.rint(north_height * (1 - y_weight) + south_height * y_weight).astype("<i2")


def build_texture(cells, width, depth, path):
    size = (4096, round(4096 * depth / width))
    image = Image.new("RGB", size, "#ffffff")
    mask = Image.new("L", size)
    grid = Image.new("L", size)
    paint, cover, lines = (ImageDraw.Draw(sheet) for sheet in (image, mask, grid))

    def pixel(point):
        return (
            (point[0] / width + 0.5) * (size[0] - 1),
            (point[1] / depth + 0.5) * (size[1] - 1),
        )

    for cell in cells:
        for polygon in cell["polygons"]:
            for index, ring in enumerate(polygon):
                pixels = [pixel(point) for point in ring]
                paint.polygon(pixels, fill=CLASSES[cell["classId"]]["color"] if index == 0 else "#ffffff")
                cover.polygon(pixels, fill=255 if index == 0 else 0)
                lines.line(pixels, fill=104, width=2, joint="curve")

    # Keep every grid stroke and the municipality outline inside the mask.
    image.paste("#1e483f", (0, 0), ImageChops.multiply(mask, grid))
    boundary = ImageChops.subtract(mask, mask.filter(ImageFilter.MinFilter(7)))
    image.paste("#214b42", (0, 0), boundary)
    image.save(path, optimize=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cache", type=Path, default=Path("/tmp/pokhara-dem"))
    args = parser.parse_args()
    args.cache.mkdir(parents=True, exist_ok=True)

    output = ROOT / "dist/3d/data"
    output.mkdir(parents=True, exist_ok=True)
    cells = read_cells()
    points = np.array([point for cell in cells for polygon in cell["polygons"] for ring in polygon for point in ring])
    world_min, world_max = points.min(axis=0), points.max(axis=0)
    centre = (world_min + world_max) / 2
    centre_lat = math.atan(math.sinh(math.pi * (1 - 2 * centre[1] / WORLD_SIZE)))
    km_per_pixel = 2 * math.pi * 6378.137 * math.cos(centre_lat) / WORLD_SIZE
    margin_pixels = TERRAIN_MARGIN / km_per_pixel
    west, north = world_min - margin_pixels
    east, south = world_max + margin_pixels
    width, depth = np.array((east - west, south - north)) * km_per_pixel
    columns, rows = (round(km * 8) + 1 for km in (width, depth))
    heights = terrain_heights(west, north, east, south, columns, rows, args.cache)
    heights.tofile(output / "heights.bin")

    def local(point):
        return [round(float(value), 6) for value in (np.array(point) - centre) * km_per_pixel]

    heights_in_region_box = heights[round(rows * TERRAIN_MARGIN / depth) : -round(rows * TERRAIN_MARGIN / depth), round(columns * TERRAIN_MARGIN / width) : -round(columns * TERRAIN_MARGIN / width)]
    for cell in cells:
        cell["center"] = local(cell["center"])
        cell["polygons"] = [[[local(point) for point in ring] for ring in polygon] for polygon in cell["polygons"]]
        for property_name in ("area", "bcr", "floors", "far"):
            cell[property_name] = round(cell[property_name], 8)
    build_texture(cells, width, depth, output / "classes.png")

    metadata = {
        "width": float(width),
        "depth": float(depth),
        "columns": columns,
        "rows": rows,
        "baseElevation": int(heights.min()) - 40,
        "heightRange": [int(heights.min()), int(heights.max())],
        "regionHeightRange": [int(heights_in_region_box.min()), int(heights_in_region_box.max())],
        "regionBounds": [local(world_min), local(world_max)],
        "classes": CLASSES,
        "area": sum(cell["area"] for cell in cells),
        "cells": cells,
    }
    (output / "terrain.json").write_text(json.dumps(metadata, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
    projection = {"center": (centre / WORLD_SIZE).tolist(), "kmPerWorld": km_per_pixel * WORLD_SIZE}
    (output / "projection.json").write_text(json.dumps(projection) + "\n", encoding="utf-8")
    for class_id, info in CLASSES.items():
        area = sum(cell["area"] for cell in cells if cell["classId"] == class_id)
        print(f"{info['name']}: {area:.4f} км²")
    print(f"{columns} × {rows}; terrain {metadata['heightRange']} m; municipality bounds {metadata['regionBounds']}")


if __name__ == "__main__":
    main()
