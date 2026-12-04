"""Generate outdoor downlink SINR tiles on a common 40 m receiver grid."""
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
PIXEL = 40  # metres, output grid
RAYS = 2048
INTERFERENCE_RANGE = 5000
HALF_TILE = 37  # 75 x 75 samples, 3 km window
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
    west, north = np.array(terrain["regionBounds"][0]) * 1000 - 6000
    east, south = np.array(terrain["regionBounds"][1]) * 1000 + 6000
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
    # Report tables 1.1?1.3: DL GHz, sector dBm, RB count, SCS kHz, elements, Tx chains.
    radios = ((.9425, 46, 50, 15, 32, 4), (2.655, 47.76, 75, 15, 32, 4),
              (2.6, 50.02, 217, 30, 128, 64))
    years = (2026, 2031)
    side = 2*HALF_TILE+1
    cols = math.ceil(math.sqrt(len(sites)))
    atlas_size = (side*cols, side*math.ceil(len(sites)/cols))
    atlases = {(year, key): Image.new("L", atlas_size) for year in years for key in RADIOS}
    grid_shape = (math.ceil((south-north)/PIXEL), math.ceil((east-west)/PIXEL))
    totals = {pair: np.zeros(grid_shape) for pair in atlases}
    strongest = {pair: np.zeros(grid_shape) for pair in atlases}
    records = []
    centres = []
    angles = np.arange(RAYS) * (2*np.pi/RAYS)
    steps = np.arange(STEP, INTERFERENCE_RANGE+2*PIXEL, STEP)
    ray_x = np.cos(angles[:, None]) * steps
    ray_z = np.sin(angles[:, None]) * steps
    half = math.ceil(INTERFERENCE_RANGE/PIXEL)+1
    offsets = np.arange(-half, half+1)
    crop = slice(half-HALF_TILE, half+HALF_TILE+1)
    for index, site in enumerate(sites):
        cell = int(site["cell"])
        x, z = project(float(site["lon"]), float(site["lat"]))
        cx, cz = round((x-west)/PIXEL), round((z-north)/PIXEL)
        centre_x, centre_z = west+cx*PIXEL, north+cz*PIXEL
        centres.append([round(centre_x/1000, 7), round(centre_z/1000, 7)])
        px, pz = np.meshgrid(centre_x+offsets*PIXEL, centre_z+offsets*PIXEL)
        dx, dz = px-x, pz-z
        distance = np.hypot(dx, dz)
        cls = int(grid[cell-1]["cls"])
        height = (25, 30, 35, 40)[cls-1]
        tx = elevation(x, z)+height
        receiver = elevation(px, pz)+1.5
        row, col = ((pz-north)/STEP).astype(int), ((px-west)/STEP).astype(int)
        outdoor = (classes[row,col] > 0) & (roofs[row,col] == 0)
        rx, rz = x+ray_x, z+ray_z
        obstacle = elevation(rx, rz) + roofs[((rz-north)/STEP).astype(int), ((rx-west)/STEP).astype(int)]
        horizon = np.maximum.accumulate((obstacle-tx)/steps, axis=1)
        horizon = np.pad(horizon, ((0,0),(1,0)), constant_values=-np.inf)
        directions = np.rint(np.arctan2(dz,dx)*RAYS/(2*np.pi)).astype(int) % RAYS
        preceding = np.clip(np.ceil(distance/STEP).astype(int)-1, 0, len(steps))
        los = (receiver-tx)/np.maximum(distance, 1) >= horizon[directions, preceding]
        d = np.maximum(distance, 10)
        d3 = np.hypot(d, tx-receiver)
        az = np.degrees(np.arctan2(-dz, dx))
        theta = np.degrees(np.arctan2(tx-receiver, d))
        target = np.s_[cz-half:cz+half+1, cx-half:cx+half+1]
        tile = np.s_[cz-HALF_TILE:cz+HALF_TILE+1, cx-HALF_TILE:cx+HALF_TILE+1]
        for band, (fc, power, rb, scs, elements, chains) in enumerate(radios):
            key = RADIOS[band]
            active = [y for y in years if site[f"{key}_{y}"] == "1"]
            if not active:
                continue
            loss = path_loss(fc, height, cls, d, d3, los)
            isd = 1.5*radii[band,cls-1]
            tilt = np.degrees(np.arctan((height-1.5)/(.7*isd/np.sqrt(3))))
            vertical = np.minimum(12*((theta-tilt)/10)**2, 20)
            base = power-10*np.log10(rb)+8+10*np.log10(elements/chains)-loss
            powers = []
            for direction in (30,150,270):
                phi = (az-direction+180)%360-180
                attenuation = np.minimum(np.minimum(12*(phi/70)**2, 25)+vertical, 25)
                powers.append(10**((base-attenuation)/10))
            combined = np.sum(powers, axis=0)
            combined[distance > INTERFERENCE_RANGE] = 0
            best = np.maximum.reduce(powers)
            best[distance > INTERFERENCE_RANGE] = 0
            noise = 10**((-174+7+10*np.log10(12*scs*1000))/10)
            for year in active:
                totals[year,key][target] += combined
                local_best = strongest[year,key][target]
                np.maximum(local_best, best, out=local_best)
                records.append((index, year, key, tile, best[crop,crop].copy(), outdoor[crop,crop].copy(), chains/2, noise))

    for index, year, key, tile, best, valid, beam, noise in records:
        interference = .5*np.maximum(totals[year,key][tile]-best, 0)
        sinr = 10*np.log10(best*beam/(interference+noise))
        assert np.isfinite(sinr).all()
        # Zero is no data. Codes 1..61 encode -5..25 dB at half-dB intervals.
        codes = np.where(valid, 1+np.rint((np.clip(sinr,-5,25)+5)*2), 0).astype("uint8")
        atlases[year,key].paste(Image.fromarray(codes), (index%cols*side,index//cols*side))
    for (year,key), atlas in atlases.items():
        atlas.save(DATA / f"sinr-{year}-{key}.png")
    # Use the same receiver grid and interference assumptions as the site tiles.
    sample = PIXEL//STEP
    outdoor = (classes[::sample, ::sample] > 0) & (roofs[::sample, ::sample] == 0)
    outdoor = outdoor[:grid_shape[0], :grid_shape[1]]
    for (year, key), best in strongest.items():
        _, _, _, scs, _, chains = radios[RADIOS.index(key)]
        noise = 10**((-174+7+10*np.log10(12*scs*1000))/10)
        interference = .5*np.maximum(totals[year,key]-best, 0)
        valid = outdoor & (best > 0)
        sinr = 10*np.log10(best[valid]*(chains/2)/(interference[valid]+noise))
        codes = np.zeros(grid_shape, dtype="uint8")
        codes[valid] = 1+np.rint((np.clip(sinr,-5,25)+5)*2).astype("uint8")
        Image.fromarray(codes).save(DATA / f"sinr-full-{year}-{key}.png")
    meta = dict(tile=side, columns=cols, pixelMetres=PIXEL, centres=centres,
                cells=[int(s["cell"]) for s in sites],
                fullOrigin=[(west-PIXEL/2)/1000, (north-PIXEL/2)/1000])
    (DATA / "sinr.json").write_text(json.dumps(meta, separators=(",", ":"))+"\n", encoding="utf-8")


def path_loss(fc, height, cls, distance, d3, los):
    """LOS and NLOS branches of IT_Lab3 pl_uma.m / pl_rma.m."""
    log = np.log10
    if cls <= 2:
        bp = 4*(height-1)*.5*fc*1e9/3e8
        clear = 28+22*log(d3)+20*log(fc)
        far = 28+40*log(d3)+20*log(fc)-9*log(bp**2+(height-1.5)**2)
        clear = np.where(distance > bp, far, clear)
        blocked = 13.54+39.08*log(d3)+20*log(fc)
    else:
        h = 10 if cls == 3 else 5
        bp = 2*np.pi*height*1.5*fc*1e9/3e8
        def direct(d):
            return (20*log(40*np.pi*d*fc/3)+min(.03*h**1.72,10)*log(d)
                    -min(.044*h**1.72,14.77)+.002*log(h)*d)
        clear = np.where(distance <= bp, direct(d3), direct(np.hypot(bp,height-1.5))+40*log(d3/bp))
        blocked = (161.04-7.1*log(20)+7.5*log(h)-(24.37-3.7*(h/height)**2)*log(height)
                   +(43.42-3.1*log(height))*(log(d3)-3)+20*log(fc)-(3.2*log(11.75*1.5)**2-4.97))
    return np.where(los, clear, np.maximum(clear, blocked))


if __name__ == "__main__":
    build(Path(sys.argv[1]))
