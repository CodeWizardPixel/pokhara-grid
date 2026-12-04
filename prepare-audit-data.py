import csv
import json
import math
import sys
from pathlib import Path

import geopandas as gpd
import osmnx as ox
import pandas as pd
import pyogrio
import shapely
from shapely.geometry import mapping

source = Path(sys.argv[1]).resolve()
sys.path.insert(0, str(source))
from region_osm import DEFAULT_LEVELS

grid_path = source / "pokhara_metropolitan_city_grid.geojson"
table_path = source / "pokhara_metropolitan_city_grid.csv"
directory = Path("dist/data")
grid = json.loads(grid_path.read_text(encoding="utf-8"))
rows = list(csv.DictReader(table_path.open(encoding="utf-8", newline="")))
assert len(rows) == len(grid["features"]) == 2015
bounds_grid = gpd.read_file(grid_path)
west, south, east, north = bounds_grid.total_bounds
ox.settings.use_cache = True
ox.settings.cache_folder = source / "cache"
boundary = ox.geocode_to_gdf("R6104486", by_osmid=True).geometry.iloc[0]
print("Reading original OpenStreetMap building data", flush=True)
b = pyogrio.read_dataframe(
    source / "nepal-latest.osm.pbf",
    sql="SELECT osm_id, osm_way_id, building, other_tags FROM multipolygons WHERE building IS NOT NULL",
    sql_dialect="OGRSQL",
    bbox=(west - .02, south - .02, east + .02, north + .02),
    TAGS_FORMAT="JSON",
)
shapely.prepare(boundary)
b = b.loc[shapely.intersects(boundary, b.geometry.array)].reset_index(drop=True)
print(f"{len(b)} buildings in Pokhara", flush=True)
tree = shapely.STRtree(b.geometry.array)
pairs = tree.query(bounds_grid.geometry.array, predicate="intersects")
ids_by_cell = [[] for _ in rows]
for cell, feature in zip(*pairs):
    ids_by_cell[int(cell)].append(int(feature))

def object_id(row):
    if row.osm_id is not None and not pd.isna(row.osm_id):
        return "r" + str(row.osm_id)
    if row.osm_way_id is not None and not pd.isna(row.osm_way_id):
        return "w" + str(row.osm_way_id)
    return None

def levels(row):
    tags = row.other_tags
    if isinstance(tags, str):
        tags = json.loads(tags)
    raw = tags.get("building:levels") if isinstance(tags, dict) else None
    try:
        number = float(raw)
    except (ValueError, TypeError):
        number = math.nan
    if math.isfinite(number):
        return max(1, min(60, number)), "osm", raw
    if row.building in DEFAULT_LEVELS:
        return DEFAULT_LEVELS[row.building], "type", raw
    return 2, "default", raw

def rounded(coords):
    if isinstance(coords[0], (float, int)):
        return [round(x, 6) for x in coords]
    return [rounded(x) for x in coords if len(x)]

def feature_for(row):
    number, provenance, raw = levels(row)
    g = mapping(row.geometry)
    return [object_id(row), row.building, number, provenance, raw, g["type"], rounded(g["coordinates"])]

def write_js(file, data, prefix, suffix=";"):
    with file.open("w", encoding="utf-8", newline="\n") as output:
        output.write(prefix)
        json.dump(data, output, ensure_ascii=True, allow_nan=False, separators=(",", ":"))
        output.write(suffix + "\n")

features = [feature_for(row) for row in b.itertuples(index=False)]
assert len(features) > 0
block_size = 24
blocks = set()
for i, (row, f) in enumerate(zip(rows, grid["features"])):
    p = f["properties"]
    assert all(abs(float(row[k]) - p[k]) < 1e-12 for k in ("bcr", "floors", "far", "cls"))
    f["id"] = i + 1
    p.update({k: float(row[k]) for k in ("lat", "lon", "area_km2")})
    p["buildings"] = len(ids_by_cell[i])
    p["measured"] = sum(features[j][3] == "osm" for j in ids_by_cell[i])

for start in range(0, len(rows), block_size):
    group = {
        i + 1: [features[j] for j in ids_by_cell[i]]
        for i in range(start, min(start + block_size, len(rows)))
        if ids_by_cell[i]
    }
    if group:
        block = start // block_size
        blocks.add(block)
        write_js(directory / f"buildings-{block}.js", group, f"window.PokharaBlocks.register({block},", ");")
write_js(directory / "grid.js", grid, "window.PokharaGrid=")
write_js(directory / "meta.js", {
    "buildingCount": len(features),
    "taggedCount": sum(f[3] == "osm" for f in features),
    "blockSize": block_size,
    "blocks": sorted(blocks),
    "date": "2026-11-18",
}, "window.PokharaMeta=")
print("Asset blocks", len(blocks), "explicit numeric levels", sum(f[3] == "osm" for f in features), flush=True)
