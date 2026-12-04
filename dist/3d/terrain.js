import * as THREE from "three";
import { OrbitControls } from "./vendor/OrbitControls.js";
import { ReliefCanvas } from "./relief-canvas.js";

const $ = id => document.getElementById(id);
const surface = $("surface");
const message = $("map-message");
const audited = new Set([905, 906, 941, 1097, 1439]);
const number = (value, digits = 0) => value.toLocaleString("ru-RU", {
  minimumFractionDigits: digits,
  maximumFractionDigits: digits,
});

async function asset(path, format) {
  const response = await fetch(path);
  if (!response.ok) throw new Error("Cannot load " + path);
  return response[format]();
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
  terrain.add(new THREE.Mesh(skirt, new THREE.MeshLambertMaterial({ color: 0xffffff, side: THREE.DoubleSide })));
  return terrain;
}

function initialise(data, heights, texture) {
  const decoder = new DataView(heights);
  if (decoder.byteLength !== data.columns * data.rows * 2) throw new Error("Invalid elevation data");
  const elevations = new Int16Array(data.columns * data.rows);
  for (let i = 0; i < elevations.length; i++) elevations[i] = decoder.getInt16(2 * i, true);

  texture.colorSpace = THREE.SRGBColorSpace;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xffffff);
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
  controls.maxZoom = 14;
  controls.maxPolarAngle = Math.PI * .44;
  controls.screenSpacePanning = false;
  controls.rotateSpeed = .75;
  controls.zoomSpeed = .85;
  controls.touches.TWO = THREE.TOUCH.DOLLY_PAN;

  const cells = new Map(data.cells.map(cell => [cell.id, cell]));
  const atPoint = makeCellIndex(data.cells);
  const tooltip = $("map-tooltip");
  const selectionLine = new THREE.LineBasicMaterial({ color: 0x123e32, depthTest: true });
  let exaggeration = Number($("height-scale").value);
  let selected = null;
  let mode = "angle";
  let pointerStart = null;

  function elevationAt(x, z) {
    const col = THREE.MathUtils.clamp((x / data.width + .5) * (data.columns - 1), 0, data.columns - 1.000001);
    const row = THREE.MathUtils.clamp((z / data.depth + .5) * (data.rows - 1), 0, data.rows - 1.000001);
    const c = Math.floor(col), r = Math.floor(row);
    const dc = col - c, dr = row - r;
    const i = r * data.columns + c;
    const north = elevations[i] * (1 - dc) + elevations[i + 1] * dc;
    const south = elevations[i + data.columns] * (1 - dc) + elevations[i + data.columns + 1] * dc;
    return north * (1 - dr) + south * dr;
  }

  const surfaceHeight = (x, z) => (elevationAt(x, z) - data.baseElevation) / 1000 * exaggeration;

  let renderPending = false;
  function render() {
    if (renderPending) return;
    renderPending = true;
    requestAnimationFrame(drawFrame);
  }

  function drawFrame() {
    renderPending = false;
    renderer.render(scene, camera);
    $("north-arrow").style.transform = "rotate(" + (controls.getAzimuthalAngle() * 180 / Math.PI) + "deg)";
    if (!selected) return;
    const [x, z] = selected.center;
    const position = new THREE.Vector3(x, surfaceHeight(x, z) + .12, z).project(camera);
    const visible = Math.abs(position.x) < .96 && Math.abs(position.y) < .88;
    tooltip.hidden = !visible;
    if (visible) {
      tooltip.style.left = (position.x / 2 + .5) * 100 + "%";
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

  function select(cell) {
    selected = cell;
    $("cell-details").hidden = !cell;
    $("cell-hint").hidden = !!cell;
    tooltip.hidden = !cell;
    if (cell) {
      const category = data.classes[cell.classId];
      $("selected-title").textContent = tooltip.textContent = "Ячейка " + cell.id;
      $("selected-class").textContent = category.name;
      $("selected-class").style.setProperty("--swatch", category.color);
      $("selected-bcr").textContent = (audited.has(cell.id) ? "≈" : "") + number(cell.bcr * 100, 2) + " %";
      $("selected-far").textContent = (audited.has(cell.id) ? "≈" : "") + number(cell.far, 4);
      $("selected-elevation").textContent = number(elevationAt(...cell.center)) + " м";
      $("selected-area").textContent = number(cell.area, 3) + " км²";
      const note = $("selected-note");
      note.hidden = !audited.has(cell.id);
      note.textContent = cell.id === 906
        ? "Пограничная ячейка. В таблице 17 принята как пригородная."
        : "BCR и FAR уточнены по спутниковому снимку.";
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

  function focusCell(cell) {
    const [x, z] = cell.center;
    const target = new THREE.Vector3(x, surfaceHeight(x, z), z);
    camera.position.add(target.clone().sub(controls.target));
    controls.target.copy(target);
    zoom(Math.max(1, 4.5 / camera.zoom));
    select(cell);
  }

  $("north").addEventListener("click", () => setView("top"));
  $("reset-view").addEventListener("click", () => setView(mode));
  $("view-angle").addEventListener("click", () => setView("angle"));
  $("view-top").addEventListener("click", () => setView("top"));
  $("zoom-in").addEventListener("click", () => zoom(1.3));
  $("zoom-out").addEventListener("click", () => zoom(1 / 1.3));
  $("clear-cell").addEventListener("click", () => select(null));
  $("height-scale").addEventListener("input", event => {
    exaggeration = Number(event.target.value);
    terrain.scale.y = exaggeration;
    $("height-value").textContent = "×" + number(exaggeration, 1);
    drawSelection();
    render();
  });
  $("cell-search").addEventListener("submit", event => {
    event.preventDefault();
    const cell = cells.get(Number($("cell-number").value));
    if (cell) focusCell(cell);
  });

  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();
  renderer.domElement.addEventListener("pointerdown", event => {
    pointerStart = event.isPrimary && event.button === 0 ? [event.clientX, event.clientY] : null;
  });
  renderer.domElement.addEventListener("pointercancel", () => { pointerStart = null; });
  renderer.domElement.addEventListener("pointerup", event => {
    const start = pointerStart;
    pointerStart = null;
    if (!start || Math.hypot(event.clientX - start[0], event.clientY - start[1]) > 5) return;
    const rect = renderer.domElement.getBoundingClientRect();
    pointer.set(2 * (event.clientX - rect.left) / rect.width - 1, 1 - 2 * (event.clientY - rect.top) / rect.height);
    camera.updateMatrixWorld();
    terrain.updateMatrixWorld();
    raycaster.setFromCamera(pointer, camera);
    const hit = raycaster.intersectObject(terrain, false)[0];
    const cell = hit && atPoint(hit.point.x, hit.point.z);
    select(cell?.id === selected?.id ? null : cell || null);
  });

  controls.addEventListener("change", render);
  new ResizeObserver(resize).observe(surface);
  terrain.scale.y = exaggeration;
  resize();
  setView("angle");
  $("grid-total").textContent = number(cells.size) + " ячеек";
  $("area-total").textContent = number(data.area, 2) + " км²";
  for (const element of document.querySelectorAll(".terrain-page [disabled]")) element.disabled = false;
  message.hidden = true;

  renderer.domElement.addEventListener("webglcontextlost", () => {
    message.textContent = "Графический контекст потерян. Обнови страницу или открой версию 1.";
    message.hidden = false;
  });
}

try {
  const [data, heights, texture] = await Promise.all([
    asset("./data/terrain.json", "json"),
    asset("./data/heights.bin", "arrayBuffer"),
    new THREE.TextureLoader().loadAsync("./data/classes.png"),
  ]);
  initialise(data, heights, texture);
} catch (error) {
  console.error(error);
  const fallback = document.createElement("img");
  fallback.src = "./data/classes.png";
  fallback.alt = "Классы местности Покхары, вид сверху";
  surface.replaceChildren(fallback);
  message.textContent = "3D недоступно. Показан вид сверху.";
}
