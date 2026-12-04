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
      const key = "full-" + year + "-" + layer.key;
      if (key !== atlasKey || !atlas) {
        atlasKey = key;
        atlas = loadAtlas(key);
      }
      const { meta, image } = await atlas;
      if (request !== revision) return;
      const tile = document.createElement("canvas");
      tile.width = image.width;
      tile.height = image.height;
      const ctx = tile.getContext("2d");
      ctx.drawImage(image, 0, 0);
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
      const [west, north] = meta.fullOrigin;
      const pxPerKmX = (map.width - 1) / terrain.width;
      const pxPerKmZ = (map.height - 1) / terrain.depth;
      const x = (map.width - 1)/2 + west * pxPerKmX;
      const y = (map.height - 1)/2 + north * pxPerKmZ;
      const width = tile.width * meta.pixelMetres / 1000 * pxPerKmX;
      const height = tile.height * meta.pixelMetres / 1000 * pxPerKmZ;
      const selectedRadiusKm = 3;
      const centreX = (map.width - 1)/2 + (tower?.group.position.x ?? 0) * pxPerKmX;
      const centreY = (map.height - 1)/2 + (tower?.group.position.z ?? 0) * pxPerKmZ;
      const radiusX = selectedRadiusKm * pxPerKmX;
      const radiusY = selectedRadiusKm * pxPerKmZ;
      saved = tower
        ? { x: Math.floor(centreX - radiusX) - 1, y: Math.floor(centreY - radiusY) - 1 }
        : { x: Math.floor(x), y: Math.floor(y) };
      saved.pixels = context.getImageData(saved.x, saved.y,
        tower ? Math.ceil(2 * radiusX) + 3 : Math.ceil(width) + 2,
        tower ? Math.ceil(2 * radiusY) + 3 : Math.ceil(height) + 2);
      context.save();
      if (tower) {
        const clip = new Path2D();
        clip.ellipse(centreX, centreY, radiusX, radiusY, 0, 0, 2 * Math.PI);
        context.clip(clip);
      }
      context.imageSmoothingEnabled = false;
      context.drawImage(tile, x, y, width, height);
      context.restore();
      texture.needsUpdate = true;
      legend.textContent = layer.name + " · " + year + (tower ? " · вокруг радиоблока, радиус 3 км" : " · Весь слой") + " · SINR сети DL, дБ";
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
