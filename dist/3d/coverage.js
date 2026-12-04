// Paint the selected SINR tile into the existing map texture so it follows the
// same terrain triangles, lighting and vertical exaggeration as the grid.
export function createCoverage(texture, terrain, legend, render) {
  const map = texture.image;
  const context = map.getContext("2d");
  const colors = [[186, 49, 74], [240, 129, 64], [250, 210, 92],
    [120, 213, 160], [51, 166, 188], [73, 119, 207], [107, 78, 182]];
  const gradient = "linear-gradient(to right," + colors.map(rgb => "rgb(" + rgb.join(",") + ")").join(",") + ")";
  let atlas, atlasKey, saved, request = 0;

  async function loadAtlas(key) {
    const [meta, image] = await Promise.all(["sinr.json", "sinr-" + key + ".png"].map(async name => {
      const response = await fetch(new URL("./data/" + name, import.meta.url));
      if (!response.ok) throw new Error("Cannot load " + name);
      return name.endsWith(".json") ? response.json() : createImageBitmap(await response.blob());
    }));
    return { meta, image };
  }

  return async (tower, layer, year) => {
    const revision = ++request;
    if (saved) {
      context.putImageData(saved.pixels, saved.x, saved.y);
      saved = null;
      texture.needsUpdate = true;
      render();
    }
    legend.hidden = !layer;
    if (!layer) return;
    legend.textContent = layer.name + " · Загрузка SINR…";
    try {
      const key = (tower ? "" : "full-") + year + "-" + layer.key;
      if (key !== atlasKey || !atlas) {
        atlasKey = key;
        atlas = loadAtlas(key);
      }
      const { meta, image } = await atlas;
      if (request !== revision) return;
      const index = tower ? meta.cells.indexOf(tower.site.cell) : -1;
      if (tower && index < 0) throw new Error("Missing coverage tile");
      const size = meta.tile;
      const tile = document.createElement("canvas");
      tile.width = tower ? size : image.width;
      tile.height = tower ? size : image.height;
      const ctx = tile.getContext("2d");
      if (tower) {
        ctx.drawImage(image, index % meta.columns * size, Math.floor(index / meta.columns) * size,
          size, size, 0, 0, size, size);
      } else {
        ctx.drawImage(image, 0, 0);
      }
      const pixels = ctx.getImageData(0, 0, tile.width, tile.height);
      for (let i = 0; i < pixels.data.length; i += 4) {
        const code = pixels.data[i];
        if (!code) {
          pixels.data[i+3] = 0;
          continue;
        }
        const value = (code-1)/10;
        const low = Math.min(Math.floor(value), colors.length-2);
        const fraction = value-low;
        for (let channel = 0; channel < 3; channel++) {
          pixels.data[i+channel] = colors[low][channel]*(1-fraction) + colors[low+1][channel]*fraction;
        }
        pixels.data[i+3] = 220;
      }
      ctx.putImageData(pixels, 0, 0);
      const extent = size * meta.pixelMetres / 1000;
      const [west, north] = tower
        ? meta.centres[index].map(value => value - extent/2) : meta.fullOrigin;
      const pxPerKmX = (map.width - 1) / terrain.width;
      const pxPerKmZ = (map.height - 1) / terrain.depth;
      const x = (map.width - 1)/2 + west * pxPerKmX;
      const y = (map.height - 1)/2 + north * pxPerKmZ;
      const width = tile.width * meta.pixelMetres / 1000 * pxPerKmX;
      const height = tile.height * meta.pixelMetres / 1000 * pxPerKmZ;
      saved = { x: Math.floor(x), y: Math.floor(y) };
      saved.pixels = context.getImageData(saved.x, saved.y, Math.ceil(width)+2, Math.ceil(height)+2);
      // The grid centre can differ from the mast by half a cell in each axis.
      // Reserve that margin to keep the entire disc inside the sampled tile.
      const radius = (size - 1) * meta.pixelMetres / 2000;
      context.save();
      if (tower) {
        const clip = new Path2D();
        clip.ellipse((map.width - 1)/2 + tower.group.position.x * pxPerKmX,
          (map.height - 1)/2 + tower.group.position.z * pxPerKmZ,
          radius * pxPerKmX, radius * pxPerKmZ, 0, 0, 2 * Math.PI);
        context.clip(clip);
      }
      context.imageSmoothingEnabled = false;
      context.drawImage(tile, x, y, width, height);
      context.restore();
      texture.needsUpdate = true;
      legend.textContent = layer.name + " · " + year + (tower ? "" : " · Весь слой") + " · SINR DL, дБ";
      const scale = document.createElement("small");
      scale.className = "sinr-scale";
      scale.style.backgroundImage = gradient;
      for (const tick of ["≤ −5", "5", "15", "≥ 25"]) {
        const label = document.createElement("b");
        label.textContent = tick;
        scale.append(label);
      }
      legend.append(scale);
      render();
    } catch (error) {
      if (request === revision) {
        atlas = null;
        legend.textContent = layer.name + " · Нет расчётных данных SINR";
      }
      console.error(error);
    }
  };
}
