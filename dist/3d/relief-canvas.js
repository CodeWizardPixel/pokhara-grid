import { Matrix4 } from "three";

// CPU renderer for browsers without WebGL. The projection and picking still
// share the same camera and elevation mesh as the WebGL renderer.
export class ReliefCanvas {
  constructor(canvas, terrain, highlight, data, texture) {
    this.domElement = canvas;
    this.context = canvas.getContext("2d", { alpha: false });
    this.terrain = terrain;
    this.highlight = highlight;
    this.matrix = new Matrix4();

    const textureCanvas = document.createElement("canvas");
    textureCanvas.width = 2048;
    textureCanvas.height = Math.round(2048 * texture.image.height / texture.image.width);
    const imageContext = textureCanvas.getContext("2d", { willReadFrequently: true });
    imageContext.drawImage(texture.image, 0, 0, textureCanvas.width, textureCanvas.height);
    this.textureWidth = textureCanvas.width;
    this.textureHeight = textureCanvas.height;
    this.texels = imageContext.getImageData(0, 0, this.textureWidth, this.textureHeight).data;

    this.vertices = [];
    this.triangles = [];
    this.skirt = [];
    const points = terrain.geometry.attributes.position;
    const normals = terrain.geometry.attributes.normal;
    const rows = sampleIndexes(data.rows, 3);
    const cols = sampleIndexes(data.columns, 3);
    for (const row of rows) for (const col of cols) {
      const i = row * data.columns + col;
      this.vertices.push({
        x: points.getX(i), y: points.getY(i), z: points.getZ(i),
        nx: normals.getX(i), ny: normals.getY(i), nz: normals.getZ(i),
        u: col / (data.columns - 1), v: row / (data.rows - 1),
      });
    }
    const width = cols.length;
    for (let row = 1; row < rows.length; row++) for (let col = 1; col < width; col++) {
      const d = row * width + col, c = d - 1, b = d - width, a = c - width;
      this.triangles.push([a, b, c], [b, d, c]);
    }
    const rim = [
      ...cols.map((_, col) => col),
      ...rows.slice(1).map((_, row) => (row + 2) * width - 1),
      ...cols.slice(1).map((_, col) => rows.length * width - col - 2),
      ...rows.slice(2).map((_, row) => (rows.length - 2 - row) * width),
    ];
    const floorStart = this.vertices.length;
    for (let i = 0; i < rim.length; i++) {
      const point = this.vertices[rim[i]];
      this.vertices.push({ ...point, y: 0 });
      const next = (i + 1) % rim.length;
      this.skirt.push([rim[i], rim[next], floorStart + i], [rim[next], floorStart + next, floorStart + i]);
    }

    this.projected = this.vertices.map(() => new Float32Array(4));
  }

  setSize(width, height) {
    const scale = Math.min(1, 1120 / width, 880 / height);
    this.width = this.domElement.width = Math.max(1, Math.round(width * scale));
    this.height = this.domElement.height = Math.max(1, Math.round(height * scale));
    this.frame = this.context.createImageData(this.width, this.height);
    this.depth = new Float32Array(this.width * this.height);
  }

  project(x, y, z, target) {
    const m = this.matrix.elements;
    target[0] = (1 + m[0] * x + m[4] * y + m[8] * z + m[12]) * this.width / 2;
    target[1] = (1 - m[1] * x - m[5] * y - m[9] * z - m[13]) * this.height / 2;
    target[2] = m[2] * x + m[6] * y + m[10] * z + m[14];
  }

  render(scene, camera) {
    if (!this.frame) return;
    scene.updateMatrixWorld();
    camera.updateMatrixWorld();
    this.matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frame.data.fill(255);
    this.depth.fill(Infinity);

    const scale = this.terrain.scale.y;
    const lightLength = Math.hypot(22, 24, 14);
    for (let i = 0; i < this.vertices.length; i++) {
      const vertex = this.vertices[i], point = this.projected[i];
      this.project(vertex.x, vertex.y * scale, vertex.z, point);
      const ny = vertex.ny / scale;
      const dot = (-22 * vertex.nx + 24 * ny - 14 * vertex.nz)
        / (Math.hypot(vertex.nx, ny, vertex.nz) * lightLength);
      point[3] = .66 + .34 * Math.max(0, dot);
    }
    for (const face of this.skirt) this.raster(face, false);
    for (const face of this.triangles) this.raster(face, true);
    this.context.putImageData(this.frame, 0, 0);
    this.drawHighlight();
  }

  raster([i0, i1, i2], textured) {
    const a = this.projected[i0], b = this.projected[i1], c = this.projected[i2];
    const abx = b[0] - a[0], aby = b[1] - a[1], acx = c[0] - a[0], acy = c[1] - a[1];
    const det = abx * acy - acx * aby;
    if (Math.abs(det) < 0.001) return;
    const minX = Math.max(0, Math.floor(Math.min(a[0], b[0], c[0])));
    const maxX = Math.min(this.width - 1, Math.ceil(Math.max(a[0], b[0], c[0])));
    const minY = Math.max(0, Math.floor(Math.min(a[1], b[1], c[1])));
    const maxY = Math.min(this.height - 1, Math.ceil(Math.max(a[1], b[1], c[1])));
    if (minX > maxX || minY > maxY) return;
    const va = this.vertices[i0], vb = this.vertices[i1], vc = this.vertices[i2];
    const du1 = vb.u - va.u, du2 = vc.u - va.u, dv1 = vb.v - va.v, dv2 = vc.v - va.v;
    const ds1 = b[3] - a[3], ds2 = c[3] - a[3], dz1 = b[2] - a[2], dz2 = c[2] - a[2];
    const stepB = acy / det, stepC = -aby / det;
    const pixels = this.frame.data;
    for (let y = minY; y <= maxY; y++) {
      const dy = y + .5 - a[1], dx = minX + .5 - a[0];
      let wb = (dx * acy - acx * dy) / det, wc = (abx * dy - dx * aby) / det;
      for (let x = minX, i = y * this.width + minX; x <= maxX; x++, i++, wb += stepB, wc += stepC) {
        if (wb < 0 || wc < 0 || wb + wc > 1) continue;
        const z = a[2] + wb * dz1 + wc * dz2;
        if (z >= this.depth[i]) continue;
        this.depth[i] = z;
        const color = i * 4;
        if (textured) {
          const tx = Math.round((va.u + wb * du1 + wc * du2) * (this.textureWidth - 1));
          const ty = Math.round((va.v + wb * dv1 + wc * dv2) * (this.textureHeight - 1));
          const texel = 4 * (ty * this.textureWidth + tx);
          const shade = a[3] + wb * ds1 + wc * ds2;
          pixels[color] = this.texels[texel] * shade;
          pixels[color + 1] = this.texels[texel + 1] * shade;
          pixels[color + 2] = this.texels[texel + 2] * shade;
        } else {
          pixels[color] = pixels[color + 1] = pixels[color + 2] = 228;
        }
      }
    }
  }

  drawHighlight() {
    const projected = new Float32Array(3);
    const ctx = this.context;
    ctx.lineWidth = 1.7;
    ctx.strokeStyle = "#123e32";
    for (const line of this.highlight.children) {
      const points = line.geometry.attributes.position;
      ctx.beginPath();
      for (let i = 0; i < points.count; i++) {
        this.project(points.getX(i), points.getY(i), points.getZ(i), projected);
        if (i === 0) ctx.moveTo(projected[0], projected[1]);
        else ctx.lineTo(projected[0], projected[1]);
      }
      ctx.closePath();
      ctx.stroke();
    }
  }
}

function sampleIndexes(count, interval) {
  const indexes = [];
  for (let i = 0; i < count - 1; i += interval) indexes.push(i);
  indexes.push(count - 1);
  return indexes;
}
