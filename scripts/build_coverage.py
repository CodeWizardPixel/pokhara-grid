"""Build outdoor direct-path coverage masks for the sites.csv plan.

Run with the matching IT_Lab3 checkout as the sole argument. B8, B7 and n41
use bits 0, 1 and 2. Each tile is centred on the physical site (north up).
"""
import csv
import json
import math
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw

DIST = Path(__file__).resolve().parents[1] / "dist"
DATA = DIST / "3d/data"
STEP = 4  # metres, terrain/roof profile sampling
PIXEL = 16  # metres, output grid
RAYS = 2048
RADIOS = ("b8", "b7", "n41")


def build(source):
    terrain = json.loads((DATA / "terrain.json").read_bytes())
    proj = json.loads((DATA / "projection.json").read_bytes())
    width, depth = terrain["width"] * 1000, terrain["depth"] * 1000
    dem = np.fromfile(DATA / "heights.bin", "<i2").reshape(terrain["rows"], terrain["columns"]).astype(float)

    def project(lon, lat):
        x = (lon + 180) / 360
        z = .5 - math.asinh(math.tan(math.radians(lat))) / (2 * math.pi)
        scale = proj["kmPerWorld"] * 1000
        return (x - proj["center"][0]) * scale, (z - proj["center"][1]) * scale

    def elevation(x, z):
        col = (x / width + .5) * (dem.shape[1] - 1)
        row = (z / depth + .5) * (dem.shape[0] - 1)
        c, r = np.floor(col).astype(int), np.floor(row).astype(int)
        u, v = col - c, row - r
        nw, ne, sw, se = dem[r, c], dem[r, c+1], dem[r+1, c], dem[r+1, c+1]
        return np.where(u+v <= 1, nw+(ne-nw)*u+(sw-nw)*v, se+(sw-se)*(1-u)+(ne-se)*(1-v))

    # Include the municipality plus the full path margin at boundary sites.
    west, north = np.array(terrain["regionBounds"][0]) * 1000 - 2000
    east, south = np.array(terrain["regionBounds"][1]) * 1000 + 2000
    size = (math.ceil((east-west)/STEP), math.ceil((south-north)/STEP))

    def raster_point(point):
        return (math.floor((point[0]-west)/STEP), math.floor((point[1]-north)/STEP))

    def paint(draw, rings, value):
        for i, ring in enumerate(rings):
            draw.polygon([raster_point(point) for point in ring], fill=0 if i else value)

    classes = Image.new("L", size)
    class_draw = ImageDraw.Draw(classes)
    with (source / "pokhara_grid.csv").open(encoding="utf-8-sig") as file:
        grid = list(csv.DictReader(file))
    for cell in terrain["cells"]:
        for polygon in cell["polygons"]:
            paint(class_draw, [[(x*1000, z*1000) for x, z in ring] for ring in polygon],
                  int(grid[cell["id"]-1]["cls"]))
    classes = np.asarray(classes)
    roofs = Image.new("L", size)
    roof_draw = ImageDraw.Draw(roofs)
    seen = set()
    for path in sorted((DIST / "data").glob("buildings-*.js")):
        records = json.loads(path.read_text(encoding="utf-8").split(",", 1)[1].strip()[:-2])
        for buildings in records.values():
            for key, _, floors, _, _, kind, coords in buildings:
                if key and key in seen:
                    continue
                seen.add(key)
                for polygon in coords if kind == "MultiPolygon" else [coords]:
                    paint(roof_draw, [[project(*p) for p in ring] for ring in polygon], round(3*floors))
    roofs = np.asarray(roofs)
    inputs = json.loads((source / "part8/results/radio_inputs.json").read_bytes())
    radii = np.array(next(s for s in inputs["scenarios"] if s["name"] == "base")["radius_m"])
    with (DATA / "sites.csv").open(encoding="utf-8-sig") as file:
        sites = list(csv.DictReader(file))
    half = math.ceil(radii.max()/PIXEL)
    side = 2*half+1
    cols = math.ceil(math.sqrt(len(sites)))
    atlas = Image.new("L", (side*cols, side*math.ceil(len(sites)/cols)))
    dz, dx = np.mgrid[-half:half+1, -half:half+1] * PIXEL
    distance = np.hypot(dx, dz)
    angles = np.arange(RAYS) * (2*np.pi/RAYS)
    directions = np.rint(np.arctan2(dz, dx)*RAYS/(2*np.pi)).astype(int) % RAYS
    steps = np.arange(1, math.ceil(radii.max()/STEP)+1) * STEP
    ray_x = np.cos(angles[:, None]) * steps
    ray_z = np.sin(angles[:, None]) * steps
    # Last obstacle strictly before the receiver. Index zero is the clear origin.
    preceding = np.clip(np.ceil(distance/STEP).astype(int)-1, 0, len(steps))
    for index, site in enumerate(sites):
        cell = int(site["cell"])
        x, z = project(float(site["lon"]), float(site["lat"]))
        # Model antenna heights in IT_Lab3/Lab3/morph_classes.m and lab3_main.m.
        tx = elevation(x, z) + (25, 30, 35, 40)[int(grid[cell-1]["cls"])-1]
        rx, rz = x+ray_x, z+ray_z
        obstacle = elevation(rx, rz) + roofs[((rz-north)/STEP).astype(int), ((rx-west)/STEP).astype(int)]
        horizon = np.maximum.accumulate((obstacle-tx)/steps, axis=1)
        horizon = np.pad(horizon, ((0, 0), (1, 0)), constant_values=-np.inf)
        px, pz = x+dx, z+dz
        row, col = ((pz-north)/STEP).astype(int), ((px-west)/STEP).astype(int)
        cls = classes[row, col].astype(int)
        visible = (elevation(px, pz)+1.5-tx)/np.maximum(distance, 1) >= horizon[directions, preceding]
        visible &= (roofs[row, col] == 0) & (cls > 0)
        mask = np.zeros(dx.shape, dtype=np.uint8)
        for band, key in enumerate(RADIOS):
            if any(site[f"{key}_{year}"] == "1" for year in (2026, 2031)):
                mask[visible & (distance <= radii[band, cls-1])] |= 1 << band
        atlas.paste(Image.fromarray(mask), (index%cols*side, index//cols*side))
    atlas.save(DATA / "coverage.png")
    meta = dict(tile=side, columns=cols, pixelMetres=PIXEL, cells=[int(s["cell"]) for s in sites])
    (DATA / "coverage.json").write_text(json.dumps(meta, separators=(",", ":"))+"\n", encoding="utf-8")


if __name__ == "__main__":
    build(Path(sys.argv[1]))
