// Paint the selected mask into the existing map texture so it follows the
// same terrain triangles, lighting and vertical exaggeration as the grid.
export function createCoverage(texture, terrain, legend, render) {
  const map = texture.image;
  const context = map.getContext("2d");
  let atlas, saved, request = 0;

  async function loadAtlas() {
    const [meta, image] = await Promise.all(["coverage.json", "coverage.png"].map(async name => {
      const response = await fetch(new URL("./data/" + name, import.meta.url));
      if (!response.ok) throw new Error("Cannot load " + name);
      return name.endsWith(".json") ? response.json() : createImageBitmap(await response.blob());
    }));
    return { meta, image };
  }

  return async (tower, layer) => {
    const revision = ++request;
    if (saved) {
      context.putImageData(saved.pixels, saved.x, saved.y);
      saved = null;
      texture.needsUpdate = true;
      render();
    }
    legend.hidden = !layer;
    if (!layer) return;
    legend.textContent = layer.name + " · Расчёт покрытия…";
    try {
      atlas ??= loadAtlas().catch(error => { atlas = null; throw error; });
      const { meta, image } = await atlas;
      if (request !== revision) return;
      const index = meta.cells.indexOf(tower.site.cell);
      if (index < 0) throw new Error("Missing coverage tile");
      const size = meta.tile;
      const tile = document.createElement("canvas");
      tile.width = tile.height = size;
      const ctx = tile.getContext("2d");
      ctx.drawImage(image, index % meta.columns * size, Math.floor(index / meta.columns) * size,
        size, size, 0, 0, size, size);
      const pixels = ctx.getImageData(0, 0, size, size);
      const bit = { b8: 1, b7: 2, n41: 4 }[layer.key];
      let any = false;
      for (let i = 0; i < pixels.data.length; i += 4) {
        const covered = (pixels.data[i] & bit) !== 0;
        any ||= covered;
        pixels.data[i] = 255;
        pixels.data[i+1] = 190;
        pixels.data[i+2] = 60;
        pixels.data[i+3] = covered ? 210 : 0;
      }
      ctx.putImageData(pixels, 0, 0);
      const extent = size * meta.pixelMetres / 1000;
      const width = extent / terrain.width * (map.width-1);
      const height = extent / terrain.depth * (map.height-1);
      const x = (.5 + tower.group.position.x / terrain.width) * (map.width-1) - width/2;
      const y = (.5 + tower.group.position.z / terrain.depth) * (map.height-1) - height/2;
      saved = { x: Math.floor(x), y: Math.floor(y) };
      saved.pixels = context.getImageData(saved.x, saved.y, Math.ceil(width)+2, Math.ceil(height)+2);
      context.imageSmoothingEnabled = false;
      context.drawImage(tile, x, y, width, height);
      texture.needsUpdate = true;
      legend.textContent = layer.name + (any ? " · Покрытие прямой видимости" : " · На сетке нет точек прямого покрытия");
      render();
    } catch (error) {
      if (request === revision) legend.textContent = layer.name + " · Нет расчётных данных";
      console.error(error);
    }
  };
}
