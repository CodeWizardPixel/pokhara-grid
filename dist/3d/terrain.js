import * as THREE from "three";
import { OrbitControls } from "./vendor/OrbitControls.js";
import { ReliefCanvas } from "./relief-canvas.js";
import { createBuildings, terrainProjection } from "./buildings.js";
import { createCoverage } from "./coverage.js?v=sinr-circle-1";

const $ = id => document.getElementById(id);
const surface = $("surface");
const message = $("map-message");
const panelToggle = $("panel-toggle");
const networkPanel = $("network-panel");
const mobileLayout = window.matchMedia("(max-width: 700px)");

function setPanelCollapsed(collapsed) {
  document.body.classList.toggle("sidebar-collapsed", collapsed);
  networkPanel.inert = collapsed;
  networkPanel.setAttribute("aria-hidden", String(collapsed));
  panelToggle.setAttribute("aria-expanded", String(!collapsed));
  const label = collapsed ? "Показать боковую панель" : "Скрыть боковую панель";
  panelToggle.setAttribute("aria-label", label);
  panelToggle.title = label;
}

setPanelCollapsed(mobileLayout.matches);
panelToggle.addEventListener("click", () => {
  setPanelCollapsed(!document.body.classList.contains("sidebar-collapsed"));
});
mobileLayout.addEventListener("change", event => {
  setPanelCollapsed(event.matches);
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && !document.body.classList.contains("sidebar-collapsed")) {
    setPanelCollapsed(true);
    panelToggle.focus();
  }
});


const number = (value, digits = 0) => value.toLocaleString("ru-RU", {
  minimumFractionDigits: digits,
  maximumFractionDigits: digits,
});

async function asset(path, format) {
  const response = await fetch(path);
  if (!response.ok) throw new Error("Cannot load " + path);
  return response[format]();
}

const NETWORK_LAYERS = [
  { key: "b8", name: "LTE B8", color: 0xa5b1cb },
  { key: "b7", name: "LTE B7", color: 0x976eab },
  { key: "n41", name: "NR n41", color: 0xe1e6ed },
];

function parseNetworkSites(csv) {
  const [header, ...lines] = csv.trim().split(/\r?\n/);
  const keys = header.split(",");
  return lines.filter(Boolean).map(line => {
    const values = Object.fromEntries(keys.map((key, index) => [key, line.split(",")[index]]));
    const site = {
      cell: Number(values.cell),
      lat: Number(values.lat),
      lon: Number(values.lon),
      years: {},
    };
    for (const year of ["2026", "2031"]) {
      site.years[year] = {
        b8: values["b8_" + year] === "1",
        b7: values["b7_" + year] === "1",
        n41: values["n41_" + year] === "1",
      };
    }
    return site;
  });
}

function ringContains(ring, x, z) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, zi] = ring[i];
    const [xj, zj] = ring[j];
    if ((zi > z) !== (zj > z) && x < (xj - xi) * (z - zi) / (zj - zi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function makeCellIndex(cells) {
  const bins = new Map();
  for (const cell of cells) {
    const points = cell.polygons.flat(1).flat(1);
    const xs = points.map(([x]) => x);
    const zs = points.map(([, z]) => z);
    for (let x = Math.floor(Math.min(...xs)); x <= Math.floor(Math.max(...xs)); x++) {
      for (let z = Math.floor(Math.min(...zs)); z <= Math.floor(Math.max(...zs)); z++) {
        const key = x + "," + z;
        if (!bins.has(key)) bins.set(key, []);
        bins.get(key).push(cell);
      }
    }
  }
  return (x, z) => (bins.get(Math.floor(x) + "," + Math.floor(z)) || []).find(cell =>
    cell.polygons.some(([outer, ...holes]) =>
      ringContains(outer, x, z) && !holes.some(hole => ringContains(hole, x, z))
    )
  );
}

// Display palette only. The original classification and source texture are unchanged.
const TERRAIN_PALETTE = {
  "#ffffff": "#090c10",
  "#c23959": "#976eab", // dense urban
  "#bc6bce": "#857397", // urban
  "#df8739": "#66728f", // suburban
  "#66968a": "#3c465c", // open
  "#1e483f": "#1b2331", // grid
  "#214b42": "#a5b1cb", // municipality outline
};

function recolorTerrainTexture(texture, data) {
  const image = texture.image;
  const canvas = document.createElement("canvas");
  canvas.width = image.width;
  canvas.height = image.height;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) throw new Error("Cannot process terrain texture");
  context.drawImage(image, 0, 0);
  const buffer = context.getImageData(0, 0, canvas.width, canvas.height);
  const pixels = new Uint32Array(buffer.data.buffer);
  const rgb = hex => {
    const n = Number.parseInt(hex.slice(1), 16);
    return [(n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  };
  const pack = ([r, g, b]) => (0xff000000 | (b << 16) | (g << 8) | r) >>> 0;
  const blend = (base, line, fraction) => base.map(
    (channel, i) => Math.round(channel * (1 - fraction) + line[i] * fraction)
  );
  const mappings = Object.entries(TERRAIN_PALETTE).map(([source, target]) => ({
    source: rgb(source),
    target: rgb(target),
  }));

  // The original PNG also contains translucent grid strokes blended into
  // each class colour. Include those blends so no green-tinted lines remain.
  const sourceGrid = rgb("#1e483f");
  const targetGrid = rgb(TERRAIN_PALETTE["#1e483f"]);
  for (const [source, target] of Object.entries(TERRAIN_PALETTE)) {
    if (source === "#ffffff" || source === "#1e483f" || source === "#214b42") continue;
    mappings.push({
      source: blend(rgb(source), sourceGrid, 104 / 255),
      target: blend(rgb(target), targetGrid, 104 / 255),
    });
  }

  const lookup = new Map(mappings.map(({ source, target }) => [pack(source), pack(target)]));
  for (let i = 0; i < pixels.length; i++) {
    let target = lookup.get(pixels[i]);
    if (target === undefined) {
      // Border pixels can have partially blended RGB values. Cache each
      // distinct colour after matching it to the nearest original tone.
      const current = [pixels[i] & 255, (pixels[i] >>> 8) & 255, (pixels[i] >>> 16) & 255];
      let minimum = Infinity;
      for (const candidate of mappings) {
        const d = candidate.source.reduce((sum, component, channel) =>
          sum + (component - current[channel]) ** 2, 0);
        if (d < minimum) {
          minimum = d;
          target = pack(candidate.target);
        }
      }
      lookup.set(pixels[i], target);
    }
    pixels[i] = target;
  }
  context.putImageData(buffer, 0, 0);
  texture.image = canvas;
  texture.needsUpdate = true;
  for (const info of Object.values(data.classes)) {
    info.color = TERRAIN_PALETTE[info.color.toLowerCase()] ?? info.color;
  }
}

function createTerrain(data, elevations, texture) {
  const geometry = new THREE.PlaneGeometry(data.width, data.depth, data.columns - 1, data.rows - 1);
  geometry.rotateX(-Math.PI / 2);
  const positions = geometry.attributes.position;
  for (let i = 0; i < positions.count; i++) {
    positions.setY(i, (elevations[i] - data.baseElevation) / 1000);
  }
  geometry.computeVertexNormals();
  const terrain = new THREE.Mesh(geometry, new THREE.MeshLambertMaterial({ map: texture }));
  const outline = [];
  for (let i = 0; i < data.columns; i++) outline.push(i);
  for (let i = 1; i < data.rows; i++) outline.push(i * data.columns + data.columns - 1);
  for (let i = data.columns - 2; i >= 0; i--) outline.push((data.rows - 1) * data.columns + i);
  for (let i = data.rows - 2; i > 0; i--) outline.push(i * data.columns);
  const faces = [];
  const point = (i, floor = false) => [positions.getX(i), floor ? 0 : positions.getY(i), positions.getZ(i)];
  for (let i = 0; i < outline.length; i++) {
    const a = outline[i], b = outline[(i + 1) % outline.length];
    faces.push(...point(a), ...point(b), ...point(a, true), ...point(b), ...point(b, true), ...point(a, true));
  }
  const skirt = new THREE.BufferGeometry();
  skirt.setAttribute("position", new THREE.Float32BufferAttribute(faces, 3));
  skirt.computeVertexNormals();
  terrain.add(new THREE.Mesh(skirt, new THREE.MeshLambertMaterial({ color: 0x090c10, side: THREE.DoubleSide })));
  return terrain;
}

function initialise(data, heights, texture, siteCsv, networkSummary, projection) {
  const decoder = new DataView(heights);
  if (decoder.byteLength !== data.columns * data.rows * 2) throw new Error("Invalid elevation data");
  const elevations = new Int16Array(data.columns * data.rows);
  for (let i = 0; i < elevations.length; i++) elevations[i] = decoder.getInt16(2 * i, true);

  texture.colorSpace = THREE.SRGBColorSpace;
  recolorTerrainTexture(texture, data);

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x090c10);
  const light = new THREE.DirectionalLight(0xffffff, 1.05);
  light.position.set(-22, 24, -14);
  scene.add(new THREE.AmbientLight(0xffffff, 1.36), light);
  const terrain = createTerrain(data, elevations, texture);
  scene.add(terrain);
  const highlight = new THREE.Group();
  scene.add(highlight);
  const canvas = document.createElement("canvas");
  const gl = canvas.getContext("webgl2", { antialias: true, alpha: false });
  const renderer = gl
    ? new THREE.WebGLRenderer({ canvas, context: gl })
    : new ReliefCanvas(canvas, terrain, highlight, data, texture);
  if (gl) {
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.75));
    texture.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  }
  canvas.setAttribute("aria-label", "Интерактивный рельеф Покхары");
  surface.append(canvas);

  const camera = new THREE.OrthographicCamera(-28, 28, 21, -21, 0.1, 220);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.minZoom = 0.35;
  controls.maxZoom = 32;
  controls.maxPolarAngle = Math.PI * .44;
  controls.screenSpacePanning = false;
  controls.rotateSpeed = .75;
  controls.zoomSpeed = .85;
  controls.touches.TWO = THREE.TOUCH.DOLLY_PAN;

  const cells = new Map(data.cells.map(cell => [cell.id, cell]));
  const atPoint = makeCellIndex(data.cells);
  const tooltip = $("map-tooltip");
  const selectionLine = new THREE.LineBasicMaterial({ color: 0xa5b1cb, depthTest: true });
  const exaggeration = 1.7;
  const project = terrainProjection(projection);
  const buildingToggle = $("layer-buildings");
  const buildingStatus = $("building-status");
  let selected = null;
  let selectedTower = null;
  let selectedLayer = null;
  const showCoverage = createCoverage(texture, data, $("coverage-legend"), render);
  let mode = "angle";
  let pointerStart = null;

  function elevationAt(x, z) {
    const col = THREE.MathUtils.clamp((x / data.width + .5) * (data.columns - 1), 0, data.columns - 1.000001);
    const row = THREE.MathUtils.clamp((z / data.depth + .5) * (data.rows - 1), 0, data.rows - 1.000001);
    const c = Math.floor(col), r = Math.floor(row);
    const dc = col - c, dr = row - r;
    const i = r * data.columns + c;
    // Sample the same two triangles as PlaneGeometry, including its diagonal.
    const nw = elevations[i], ne = elevations[i + 1];
    const sw = elevations[i + data.columns], se = elevations[i + data.columns + 1];
    return dc + dr <= 1
      ? nw + (ne - nw) * dc + (sw - nw) * dr
      : se + (sw - se) * (1 - dc) + (ne - se) * (1 - dr);
  }

  const surfaceHeight = (x, z) => (elevationAt(x, z) - data.baseElevation) / 1000 * exaggeration;


  const networkSites = parseNetworkSites(siteCsv);
  const network = { year: "2026", enabled: new Set(NETWORK_LAYERS.map(layer => layer.key)) };
  const mastGeometry = new THREE.CylinderGeometry(.018, .075, .57, 4);
  const mastMaterial = new THREE.MeshStandardMaterial({ color: 0x8090a9 });
  const antennaGeometry = new THREE.BoxGeometry(.126, .078, .094);
  const mastEdges = new THREE.EdgesGeometry(mastGeometry);
  const antennaEdges = new THREE.EdgesGeometry(antennaGeometry);
  const towerLine = new THREE.LineBasicMaterial({ color: 0xffffff, transparent: true, opacity: .78, depthWrite: false });
  const antennaOutline = new THREE.LineSegments(
    antennaEdges,
    new THREE.LineBasicMaterial({ color: 0xffffff }),
  );
  antennaOutline.scale.setScalar(1.02);
  const materials = Object.fromEntries(NETWORK_LAYERS.map(layer => [
    layer.key, new THREE.MeshStandardMaterial({ color: layer.color, roughness: .48 }),
  ]));
  const towers = [];
  const unmapped = [];
  for (const site of networkSites) {
    const cell = cells.get(site.cell);
    if (!cell) { unmapped.push(site.cell); continue; }
    const [x, z] = project(site.lon, site.lat);
    const group = new THREE.Group();
    group.position.set(x, surfaceHeight(x, z), z);
    const mast = new THREE.Mesh(mastGeometry, mastMaterial);
    mast.add(new THREE.LineSegments(mastEdges, towerLine));
    mast.position.y = .282;
    group.add(mast);
    const antennas = NETWORK_LAYERS.filter(({ key }) => site.years["2026"][key] || site.years["2031"][key])
      .map(layer => {
        const mesh = new THREE.Mesh(antennaGeometry, materials[layer.key]);
        mesh.add(new THREE.LineSegments(antennaEdges, towerLine));
        mesh.userData.layer = layer;
        group.add(mesh);
        return { mesh, layer };
      });
    const tower = { group, antennas, cell, site };
    for (const part of group.children) part.userData.tower = tower;
    scene.add(group);
    towers.push(tower);
  }

  let visibleParts = [];
  function updateTowers() {
    for (const tower of towers) {
      let level = 0;
      for (const { mesh, layer } of tower.antennas) {
        mesh.visible = network.enabled.has(layer.key) && tower.site.years[network.year][layer.key];
        if (mesh.visible) mesh.position.y = .535 - .088 * level++;
      }
      tower.group.visible = level > 0;
    }
    visibleParts = gl ? towers.filter(tower => tower.group.visible)
      .flatMap(tower => tower.group.children.filter(part => part.visible)) : [];
  }

  function updateNetworkPanel() {
    const summary = networkSummary[network.year];
    for (const layer of NETWORK_LAYERS) {
      const expected = summary.by_layer.find(entry => entry.layer === layer.name)?.installations;
      $("count-" + layer.key).textContent = number(expected ?? 0);
      $("layer-" + layer.key).closest("label").classList.toggle("is-inactive", !network.enabled.has(layer.key));
    }
    for (const year of ["2026", "2031"]) {
      $("network-" + year).setAttribute("aria-pressed", year === network.year ? "true" : "false");
    }
    const visible = gl ? towers.filter(tower => tower.group.visible).length : 0;
    $("sites-visible").textContent = number(visible);
    $("sites-total").textContent = number(summary.physical_sites);
    $("network-capacity").textContent = number(summary.nominal_mbps / 1000, 2) + " Гбит/с";
    $("network-traffic").textContent = number(summary.served_mbps / 1000, 2) + " Гбит/с";

    const consistent = networkSites.filter(site =>
      NETWORK_LAYERS.some(layer => site.years[network.year][layer.key])
    ).length === summary.physical_sites && NETWORK_LAYERS.every(layer =>
      networkSites.filter(site => site.years[network.year][layer.key]).length ===
      summary.by_layer.find(entry => entry.layer === layer.name)?.installations
    );
    const status = $("network-status");
    status.classList.toggle("is-empty", visible === 0);
    status.classList.toggle("is-error", unmapped.length > 0 || !consistent);
    status.textContent = !gl ? "Для 3D-моделей требуется WebGL 2."
      : unmapped.length
      ? "Не найдены ячейки для " + unmapped.length + " площадок."
      : !consistent
        ? "Число площадок не совпадает с исходной сводкой. Проверьте выгрузку."
        : visible === 0
          ? "Площадки не отображаются. Включите хотя бы один слой сети."
          : "Источник: IT_Lab3/part8/results. План предварительный.";

  }

  function changeNetwork() {
    updateTowers();
    if (selectedTower) {
      if (selectedTower.group.visible) {
        const active = selectedTower.antennas.some(a => a.layer === selectedLayer && a.mesh.visible);
        select(selected, selectedTower, active ? selectedLayer : null);
      }
      else select(null);
    }
    updateNetworkPanel();
    render();
  }

  for (const year of ["2026", "2031"]) {
    $("network-" + year).addEventListener("click", () => {
      network.year = year;
      changeNetwork();
    });
  }
  for (const layer of NETWORK_LAYERS) {
    $("layer-" + layer.key).addEventListener("change", event => {
      if (event.target.checked) network.enabled.add(layer.key);
      else network.enabled.delete(layer.key);
      changeNetwork();
    });
  }

  let renderPending = false;
  function render() {
    if (renderPending) return;
    renderPending = true;
    requestAnimationFrame(drawFrame);
  }

  const updateBuildings = gl && window.PokharaMeta
    ? createBuildings(scene, data.cells, window.PokharaMeta, project, surfaceHeight, atPoint, render, buildingStatus)
    : null;
  buildingToggle.addEventListener("change", render);

  function drawFrame() {
    renderPending = false;
    const towerScale = 1.5 * Math.max(.17, 1 / Math.max(1, camera.zoom));
    for (const tower of towers) {
      if (tower.group.visible) tower.group.scale.setScalar(towerScale);
    }
    updateAntennaHover();
    updateBuildings?.(camera, controls.target, buildingToggle.checked);
    renderer.render(scene, camera);
    $("north-arrow").style.transform = "rotate(" + (controls.getAzimuthalAngle() * 180 / Math.PI) + "deg)";
    if (!selected) return;
    const [x, z] = selectedTower
      ? [selectedTower.group.position.x, selectedTower.group.position.z] : selected.center;
    const position = new THREE.Vector3(x, surfaceHeight(x, z) + (selectedTower ? .59 * towerScale : .12), z).project(camera);
    const visible = Math.abs(position.x) < .98 && Math.abs(position.y) < .96;
    tooltip.hidden = !visible;
    if (visible) {
      const halfWidth = tooltip.offsetWidth / 2;
      const left = (position.x / 2 + .5) * surface.clientWidth;
      tooltip.style.left = THREE.MathUtils.clamp(left, halfWidth, surface.clientWidth - halfWidth) + "px";
      tooltip.style.top = (-position.y / 2 + .5) * 100 + "%";
    }
  }

  function setView(view) {
    mode = view;
    const target = new THREE.Vector3(0, 1.15, 0);
    const offset = view === "top" ? new THREE.Vector3(0, 76, .01) : new THREE.Vector3(23, 62, 46);
    controls.target.copy(target);
    camera.position.copy(target).add(offset);
    camera.zoom = 1;
    camera.updateProjectionMatrix();
    camera.lookAt(target);
    camera.updateMatrixWorld();

    // Fit the full region, including its relief, in the viewport at this angle.
    const projected = new THREE.Vector3();
    const [[west, north], [east, south]] = data.regionBounds;
    const heights = data.regionHeightRange.map(e => (e - data.baseElevation) / 1000 * exaggeration);
    let extent = 0;
    for (const x of [west, east]) for (const z of [north, south]) for (const y of heights) {
      projected.set(x, y, z).project(camera);
      extent = Math.max(extent, Math.abs(projected.x), Math.abs(projected.y));
    }
    camera.zoom = THREE.MathUtils.clamp(.9 / extent, controls.minZoom, controls.maxZoom);
    camera.updateProjectionMatrix();
    $("view-angle").setAttribute("aria-pressed", view === "angle");
    $("view-top").setAttribute("aria-pressed", view === "top");
    controls.update();
    render();
  }

  function resize() {
    const width = surface.clientWidth, height = surface.clientHeight;
    if (!width || !height) return;
    const aspect = width / height;
    camera.left = -21 * aspect;
    camera.right = 21 * aspect;
    renderer.setSize(width, height, false);
    camera.updateProjectionMatrix();
    render();
  }

  function drawSelection() {
    for (const line of [...highlight.children]) {
      highlight.remove(line);
      line.geometry.dispose();
    }
    if (!selected) return;

    for (const ring of selected.polygons.flat(1)) {
      const points = [];
      for (let i = 1; i < ring.length; i++) {
        const [[x0, z0], [x1, z1]] = [ring[i - 1], ring[i]];
        const steps = Math.max(1, Math.ceil(Math.hypot(x1 - x0, z1 - z0) / .035));
        for (let k = 0; k < steps; k++) {
          const x = THREE.MathUtils.lerp(x0, x1, k / steps);
          const z = THREE.MathUtils.lerp(z0, z1, k / steps);
          points.push(new THREE.Vector3(x, surfaceHeight(x, z) + .05, z));
        }
      }
      highlight.add(new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(points), selectionLine));
    }
  }

  function select(cell, tower = null, layer = null) {
    selected = cell;
    selectedTower = cell ? tower : null;
    selectedLayer = layer;
    void showCoverage(selectedTower, selectedLayer, network.year);
    tooltip.hidden = !cell;
    if (cell) tooltip.textContent = "Ячейка " + cell.id;
    if (selectedTower) {
      const { site } = tower;
      const layers = layer ? [layer.name] : NETWORK_LAYERS.filter(({ key }) => site.years[network.year][key]).map(({ name }) => name);
      tooltip.textContent = "Площадка · ячейка " + cell.id + " · " + network.year + "\n"
        + layers.join(" / ") + "\n" + data.classes[cell.classId].name + "\n"
        + site.lat.toFixed(5) + "° с. ш., " + site.lon.toFixed(5) + "° в. д.";
    }
    drawSelection();
    render();
  }

  function zoom(multiplier) {
    camera.zoom = THREE.MathUtils.clamp(camera.zoom * multiplier, controls.minZoom, controls.maxZoom);
    camera.updateProjectionMatrix();
    controls.update();
    render();
  }

  $("north").addEventListener("click", () => setView("top"));
  $("reset-view").addEventListener("click", () => setView(mode));
  $("view-angle").addEventListener("click", () => setView("angle"));
  $("view-top").addEventListener("click", () => setView("top"));
  $("zoom-in").addEventListener("click", () => zoom(1.3));
  $("zoom-out").addEventListener("click", () => zoom(1 / 1.3));
  $("view-buildings").addEventListener("click", () => {
    const city = data.cells.reduce((best, cell) => cell.far > best.far ? cell : best);
    const [x, z] = city.center;
    buildingToggle.checked = true;
    setView("angle");
    const offset = new THREE.Vector3(23, 33, 46);
    controls.target.set(x, surfaceHeight(x, z), z);
    camera.position.copy(controls.target).add(offset);
    camera.zoom = 18;
    camera.updateProjectionMatrix();
    controls.update();
    render();
  });
  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  let hoverPoint = null;

  function setMapRay(x, y) {
    const rect = canvas.getBoundingClientRect();
    if (x < rect.left || x >= rect.right || y < rect.top || y >= rect.bottom) return false;
    pointer.set(2 * (x - rect.left) / rect.width - 1, 1 - 2 * (y - rect.top) / rect.height);
    camera.updateMatrixWorld();
    scene.updateMatrixWorld();
    raycaster.setFromCamera(pointer, camera);
    return true;
  }

  function updateAntennaHover() {
    let antenna = null;
    if (hoverPoint && setMapRay(...hoverPoint)) {
      const hit = raycaster.intersectObjects(visibleParts, false)[0];
      if (hit?.object.userData.layer) {
        const ground = raycaster.intersectObject(terrain, false)[0];
        if (!ground || hit.distance <= ground.distance) antenna = hit.object;
      }
    }
    if (antenna === antennaOutline.parent) return;
    antennaOutline.removeFromParent();
    if (antenna) antenna.add(antennaOutline);
    canvas.style.cursor = antenna ? "pointer" : "";
  }

  function clearHover() {
    hoverPoint = null;
    render();
  }

  canvas.addEventListener("pointermove", event => {
    if (!gl || !event.isPrimary) return;
    hoverPoint = event.pointerType !== "touch" && !event.buttons ? [event.clientX, event.clientY] : null;
    render();
  });
  canvas.addEventListener("pointerleave", clearHover);
  renderer.domElement.addEventListener("pointerdown", event => {
    clearHover();
    pointerStart = event.isPrimary && event.button === 0 ? [event.clientX, event.clientY] : null;
  });
  renderer.domElement.addEventListener("pointercancel", () => {
    pointerStart = null;
    clearHover();
  });
  renderer.domElement.addEventListener("pointerup", event => {
    const start = pointerStart;
    pointerStart = null;
    if (gl && event.isPrimary && event.pointerType !== "touch" && !event.buttons) {
      hoverPoint = [event.clientX, event.clientY];
      render();
    }
    if (!start || Math.hypot(event.clientX - start[0], event.clientY - start[1]) > 5) return;
    if (!setMapRay(event.clientX, event.clientY)) return;
    const hit = raycaster.intersectObject(terrain, false)[0];
    const stationHit = raycaster.intersectObjects(visibleParts, false)[0];
    const tower = stationHit && (!hit || stationHit.distance <= hit.distance)
      ? stationHit.object.userData.tower : null;
    const cell = tower?.cell || (hit && atPoint(hit.point.x, hit.point.z));
    const layer = tower && stationHit.object.userData.layer || null;
    if (cell?.id === selected?.id && tower === selectedTower && layer === selectedLayer) select(null);
    else select(cell || null, tower, layer);
  });

  controls.addEventListener("change", render);
  new ResizeObserver(resize).observe(surface);
  terrain.scale.y = exaggeration;
  resize();
  setView("angle");
  changeNetwork();
  for (const element of document.querySelectorAll(".terrain-page [disabled]")) element.disabled = false;
  if (!updateBuildings) {
    buildingToggle.disabled = $("view-buildings").disabled = true;
    buildingStatus.textContent = gl ? "Не загрузился список контуров." : "Для 3D-застройки требуется WebGL 2.";
  }
  message.hidden = true;

  renderer.domElement.addEventListener("webglcontextlost", () => {
    message.textContent = "Графический контекст потерян. Обновите страницу для восстановления 3D-карты.";
    message.hidden = false;
  });
}

try {
  const [data, heights, texture, siteCsv, summary, projection] = await Promise.all([
    asset("./data/terrain.json", "json"),
    asset("./data/heights.bin", "arrayBuffer"),
    new THREE.TextureLoader().loadAsync("./data/classes.png"),
    asset("./data/sites.csv", "text"),
    asset("./data/summary.json", "json"),
    asset("./data/projection.json", "json"),
  ]);
  initialise(data, heights, texture, siteCsv, summary, projection);
} catch (error) {
  console.error(error);
  const fallback = document.createElement("img");
  fallback.alt = "Классы местности Покхары, вид сверху";
  fallback.addEventListener("load", function recolorFallback() {
    fallback.removeEventListener("load", recolorFallback);
    try {
      const prepared = { image: fallback };
      recolorTerrainTexture(prepared, { classes: {} });
      fallback.src = prepared.image.toDataURL("image/png");
    } catch (reason) {
      console.error("Could not recolor the fallback terrain image", reason);
    }
  });
  fallback.src = "./data/classes.png";
  surface.replaceChildren(fallback);
  message.textContent = "3D недоступно. Показан вид сверху.";
}
