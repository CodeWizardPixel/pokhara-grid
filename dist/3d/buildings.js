import * as THREE from "three";

const BUILDING_ZOOM = 7;

export function terrainProjection({ center, kmPerWorld }) {
  return (lon, lat) => {
    const sine = Math.sin(THREE.MathUtils.degToRad(lat));
    const x = (lon + 180) / 360;
    const z = .5 - Math.log((1 + sine) / (1 - sine)) / (4 * Math.PI);
    return [(x - center[0]) * kmPerWorld, (z - center[1]) * kmPerWorld];
  };
}

function buildingMesh(features, project, surfaceHeight, atPoint, blockFor, block, material) {
  const positions = [];
  const seen = new Set();
  for (const [id, , floors, , , type, coordinates] of features) {
    if (id && seen.has(id)) continue;
    seen.add(id);

    const polygons = (type === "Polygon" ? [coordinates] : coordinates).map(polygon =>
      polygon.map(ring => ring.map(([lon, lat]) => new THREE.Vector2(...project(lon, lat))))
    );
    // The audit stores whole footprints in every intersecting cell.
    let owner;
    for (const point of polygons.flat(2)) {
      owner = atPoint(point.x, point.y);
      if (owner) break;
    }
    if (owner && blockFor(owner.id) !== block) continue;

    for (const [outer, ...inner] of polygons) {
      if (!outer) continue;
      const rings = [outer, ...inner].map((ring, index) => {
        const points = ring.filter((point, i) => !point.equals(ring[(i + 1) % ring.length]));
        if (points.length >= 3 && THREE.ShapeUtils.isClockWise(points) !== (index > 0)) points.reverse();
        return points;
      });
      if (rings[0].length < 3) continue;
      const [contour, ...holes] = rings.filter(ring => ring.length >= 3);
      const vertices = [contour, ...holes].flat();
      const ground = new Map(vertices.map(point => [point, surfaceHeight(point.x, point.y)]));
      const roof = Math.max(...ground.values()) + floors * .003;
      const put = (point, y) => positions.push(point.x, y, point.y);
      for (const [i, j, k] of THREE.ShapeUtils.triangulateShape(contour, holes)) {
        const [a, b, c] = [vertices[i], vertices[j], vertices[k]];
        const cross = (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
        put(a, roof);
        put(cross > 0 ? c : b, roof);
        put(cross > 0 ? b : c, roof);
      }
      for (const ring of [contour, ...holes]) {
        for (let i = 0; i < ring.length; i++) {
          const a = ring[i], b = ring[(i + 1) % ring.length];
          const bottomA = ground.get(a) - .001, bottomB = ground.get(b) - .001;
          put(a, bottomA);
          put(a, roof);
          put(b, bottomB);
          put(b, bottomB);
          put(a, roof);
          put(b, roof);
        }
      }
    }
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute(positions, 3));
  geometry.computeVertexNormals();
  return new THREE.Mesh(geometry, material);
}

export function createBuildings(scene, cells, manifest, project, surfaceHeight, atPoint, render, status) {
  const blockFor = id => Math.floor((id - 1) / manifest.blockSize);
  const blocks = new Map(manifest.blocks.map(id => [id, []]));
  for (const cell of cells) {
    const coverage = blocks.get(blockFor(cell.id));
    if (!coverage) continue;
    const bounds = new THREE.Box3();
    for (const [x, z] of cell.polygons.flat(2)) {
      const y = surfaceHeight(x, z);
      bounds.expandByPoint(new THREE.Vector3(x, y, z));
    }
    bounds.expandByScalar(.35);
    coverage.push({ bounds, center: bounds.getCenter(new THREE.Vector3()) });
  }

  const material = new THREE.MeshLambertMaterial({ color: 0xc3cbd3 });
  const frustum = new THREE.Frustum();
  const matrix = new THREE.Matrix4();
  const cached = new Map();
  const loading = new Set();
  const failed = new Set();
  let visible = new Set();

  async function load(block) {
    loading.add(block);
    try {
      const response = await fetch(new URL(`../data/buildings-${block}.js`, import.meta.url));
      if (!response.ok) throw new Error(`Buildings ${block}: HTTP ${response.status}`);
      // Reuse the audit export as data without running the legacy map scripts.
      const source = (await response.text()).trim();
      const prefix = `window.PokharaBlocks.register(${block},`;
      if (!source.startsWith(prefix) || !source.endsWith(");")) throw new Error("Invalid building block");
      const features = Object.values(JSON.parse(source.slice(prefix.length, -2))).flat();
      const mesh = buildingMesh(features, project, surfaceHeight, atPoint, blockFor, block, material);
      mesh.visible = false;
      cached.set(block, mesh);
      scene.add(mesh);
    } catch (error) {
      console.error(error);
      failed.add(block);
    } finally {
      loading.delete(block);
      render();
    }
  }

  return (camera, target, enabled) => {
    const distances = [];
    if (enabled && camera.zoom >= BUILDING_ZOOM) {
      camera.updateMatrixWorld();
      frustum.setFromProjectionMatrix(matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
      for (const [block, coverage] of blocks) {
        let distance = Infinity;
        for (const { bounds, center } of coverage) {
          if (frustum.intersectsBox(bounds)) distance = Math.min(distance, center.distanceToSquared(target));
        }
        if (Number.isFinite(distance)) distances.push([block, distance]);
      }
    }
    const nearby = distances.sort((a, b) => a[1] - b[1]).map(([id]) => id);
    for (const block of visible) {
      const mesh = cached.get(block);
      if (mesh) mesh.visible = false;
    }
    visible = new Set(nearby);
    for (const block of nearby) {
      const mesh = cached.get(block);
      if (mesh) {
        mesh.visible = true;
        cached.delete(block);
        cached.set(block, mesh);
      } else if (loading.size < 3 && !loading.has(block) && !failed.has(block)) {
        void load(block);
      }
    }
    for (const [block, mesh] of cached) {
      if (cached.size <= 16) break;
      if (visible.has(block)) continue;
      mesh.geometry.dispose();
      scene.remove(mesh);
      cached.delete(block);
    }
    const text = !enabled ? "Застройка скрыта."
      : camera.zoom < BUILDING_ZOOM ? "Приблизьте карту, чтобы увидеть здания."
      : nearby.some(block => failed.has(block)) ? "Часть контуров недоступна."
      : nearby.some(block => !cached.has(block)) ? "Загружаются контуры зданий…"
      : nearby.length ? "" : "В этой области нет контуров зданий.";
    if (status.textContent !== text) status.textContent = text;
    return nearby.some(block => {
      const mesh = cached.get(block);
      return mesh && mesh.geometry.attributes.position.count > 0 && frustum.intersectsObject(mesh);
    });
  };
}
