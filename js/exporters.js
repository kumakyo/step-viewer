// メッシュ (三角形の集まり) の形式への書き出し。STL、OBJ、PLY、GLB、3MF。
// parts: [{ name, color: [r, g, b] (リニア、0-1), position: Float32Array, index: Uint32Array }]
// 座標は mm、Z が上。

export const EXPORT_FORMATS = [
  { id: "stl", ext: "stl", label: "STL", note: "3D printing (binary)", mime: "model/stl" },
  { id: "stl-ascii", ext: "stl", label: "STL", note: "Text (ASCII)", mime: "model/stl" },
  { id: "3mf", ext: "3mf", label: "3MF", note: "3D printing, with colors", mime: "model/3mf" },
  { id: "obj", ext: "obj", label: "OBJ", note: "Wavefront, parts as groups", mime: "model/obj" },
  { id: "glb", ext: "glb", label: "GLB", note: "glTF 2.0, with colors", mime: "model/gltf-binary" },
  { id: "ply", ext: "ply", label: "PLY", note: "Binary, with colors", mime: "application/octet-stream" },
];

const encoder = new TextEncoder();
const triangleCount = (parts) => parts.reduce((n, p) => n + p.index.length / 3, 0);
const toSrgb = (v) => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);
const srgbByte = (v) => Math.max(0, Math.min(255, Math.round(toSrgb(v) * 255)));
const hex2 = (n) => n.toString(16).padStart(2, "0").toUpperCase();
// 小数の桁を抑えて、ファイルを小さくする (0.1 μm まで)
const num = (v) => {
  const s = v.toFixed(4);
  return s.includes(".") ? s.replace(/\.?0+$/, "") || "0" : s;
};
const xml = (s) => String(s).replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]);

// 同じ位置にある頂点を 1 つにまとめる。CAD の面ごとに別々だった頂点がつながり、すき間のない立体として扱える。
// つぶれた三角形 (2 つの頂点が同じになったもの) は捨てる
export function weld(position, index) {
  const count = position.length / 3;
  const bits = new Int32Array(position.buffer, position.byteOffset, position.length);
  let size = 16;
  while (size < count * 2) size *= 2;
  const table = new Int32Array(size).fill(-1);
  const remap = new Uint32Array(count);
  const out = new Float32Array(position.length);
  let unique = 0;
  for (let i = 0; i < count; i++) {
    // -0 と 0 を同じ位置として扱う
    const x = position[i * 3] === 0 ? 0 : bits[i * 3];
    const y = position[i * 3 + 1] === 0 ? 0 : bits[i * 3 + 1];
    const z = position[i * 3 + 2] === 0 ? 0 : bits[i * 3 + 2];
    let slot = ((Math.imul(x, 73856093) ^ Math.imul(y, 19349663) ^ Math.imul(z, 83492791)) >>> 0) & (size - 1);
    for (;;) {
      const found = table[slot];
      if (found === -1) {
        table[slot] = unique;
        out[unique * 3] = position[i * 3];
        out[unique * 3 + 1] = position[i * 3 + 1];
        out[unique * 3 + 2] = position[i * 3 + 2];
        remap[i] = unique++;
        break;
      }
      if (out[found * 3] === position[i * 3] && out[found * 3 + 1] === position[i * 3 + 1] && out[found * 3 + 2] === position[i * 3 + 2]) {
        remap[i] = found;
        break;
      }
      slot = (slot + 1) & (size - 1);
    }
  }
  const welded = new Uint32Array(index.length);
  let n = 0;
  for (let t = 0; t < index.length; t += 3) {
    const a = remap[index[t]];
    const b = remap[index[t + 1]];
    const c = remap[index[t + 2]];
    if (a === b || b === c || c === a) continue;
    welded[n++] = a;
    welded[n++] = b;
    welded[n++] = c;
  }
  return { position: out.slice(0, unique * 3), index: welded.slice(0, n) };
}

function faceNormal(p, a, b, c, out) {
  const ux = p[b] - p[a], uy = p[b + 1] - p[a + 1], uz = p[b + 2] - p[a + 2];
  const vx = p[c] - p[a], vy = p[c + 1] - p[a + 1], vz = p[c + 2] - p[a + 2];
  let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
  const length = Math.hypot(nx, ny, nz) || 1;
  out[0] = nx / length;
  out[1] = ny / length;
  out[2] = nz / length;
}

// ---- STL ---------------------------------------------------------------------
export function toStlBinary(parts, title = "") {
  const count = triangleCount(parts);
  const buffer = new ArrayBuffer(84 + count * 50);
  const view = new DataView(buffer);
  // 見出しは 80 バイト。「solid」で始めると文字形式と誤解されるので避ける
  new Uint8Array(buffer, 0, 80).set(encoder.encode(`Binary STL - ${title}`.replace(/[^\x20-\x7e]/g, "_")).subarray(0, 80));
  view.setUint32(80, count, true);
  let at = 84;
  const n = [0, 0, 0];
  for (const { position, index } of parts) {
    for (let t = 0; t < index.length; t += 3) {
      const a = index[t] * 3, b = index[t + 1] * 3, c = index[t + 2] * 3;
      faceNormal(position, a, b, c, n);
      view.setFloat32(at, n[0], true);
      view.setFloat32(at + 4, n[1], true);
      view.setFloat32(at + 8, n[2], true);
      at += 12;
      for (const v of [a, b, c]) {
        view.setFloat32(at, position[v], true);
        view.setFloat32(at + 4, position[v + 1], true);
        view.setFloat32(at + 8, position[v + 2], true);
        at += 12;
      }
      at += 2; // 属性 (使わない)
    }
  }
  return new Blob([buffer], { type: "model/stl" });
}

export function toStlAscii(parts, title = "model") {
  const name = title.replace(/[^\x21-\x7e]/g, "_") || "model";
  const chunks = [`solid ${name}\n`];
  const n = [0, 0, 0];
  let lines = [];
  for (const { position, index } of parts) {
    for (let t = 0; t < index.length; t += 3) {
      const a = index[t] * 3, b = index[t + 1] * 3, c = index[t + 2] * 3;
      faceNormal(position, a, b, c, n);
      lines.push(
        `facet normal ${n[0].toExponential(6)} ${n[1].toExponential(6)} ${n[2].toExponential(6)}\n outer loop\n` +
          `  vertex ${position[a].toExponential(6)} ${position[a + 1].toExponential(6)} ${position[a + 2].toExponential(6)}\n` +
          `  vertex ${position[b].toExponential(6)} ${position[b + 1].toExponential(6)} ${position[b + 2].toExponential(6)}\n` +
          `  vertex ${position[c].toExponential(6)} ${position[c + 1].toExponential(6)} ${position[c + 2].toExponential(6)}\n endloop\nendfacet\n`,
      );
      if (lines.length >= 20000) {
        chunks.push(lines.join(""));
        lines = [];
      }
    }
  }
  chunks.push(lines.join(""), `endsolid ${name}\n`);
  return new Blob(chunks, { type: "model/stl" });
}

// ---- OBJ ---------------------------------------------------------------------
export function toObj(parts, title = "") {
  const chunks = [`# ${title.replace(/[\r\n]/g, " ")}\n# Units: millimeters. Z is up.\n`];
  let offset = 1; // OBJ の頂点番号は 1 から、ファイル全体で通し
  for (const [i, part] of parts.entries()) {
    const { position, index } = weld(part.position, part.index);
    const lines = [`o ${(part.name || `Part ${i + 1}`).replace(/\s+/g, "_")}\n`];
    for (let v = 0; v < position.length; v += 3) lines.push(`v ${num(position[v])} ${num(position[v + 1])} ${num(position[v + 2])}\n`);
    for (let t = 0; t < index.length; t += 3) lines.push(`f ${index[t] + offset} ${index[t + 1] + offset} ${index[t + 2] + offset}\n`);
    offset += position.length / 3;
    chunks.push(lines.join(""));
  }
  return new Blob(chunks, { type: "model/obj" });
}

// ---- PLY ---------------------------------------------------------------------
export function toPly(parts) {
  const welded = parts.map((p) => weld(p.position, p.index));
  const vertices = welded.reduce((n, w) => n + w.position.length / 3, 0);
  const faces = welded.reduce((n, w) => n + w.index.length / 3, 0);
  const header = encoder.encode(
    `ply\nformat binary_little_endian 1.0\ncomment Units: millimeters. Z is up.\nelement vertex ${vertices}\n` +
      "property float x\nproperty float y\nproperty float z\nproperty uchar red\nproperty uchar green\nproperty uchar blue\n" +
      `element face ${faces}\nproperty list uchar uint vertex_indices\nend_header\n`,
  );
  const buffer = new ArrayBuffer(vertices * 15 + faces * 13);
  const view = new DataView(buffer);
  let at = 0;
  for (const [i, w] of welded.entries()) {
    const [r, g, b] = parts[i].color.map(srgbByte);
    for (let v = 0; v < w.position.length; v += 3) {
      view.setFloat32(at, w.position[v], true);
      view.setFloat32(at + 4, w.position[v + 1], true);
      view.setFloat32(at + 8, w.position[v + 2], true);
      view.setUint8(at + 12, r);
      view.setUint8(at + 13, g);
      view.setUint8(at + 14, b);
      at += 15;
    }
  }
  let offset = 0;
  for (const w of welded) {
    for (let t = 0; t < w.index.length; t += 3) {
      view.setUint8(at, 3);
      view.setUint32(at + 1, w.index[t] + offset, true);
      view.setUint32(at + 5, w.index[t + 1] + offset, true);
      view.setUint32(at + 9, w.index[t + 2] + offset, true);
      at += 13;
    }
    offset += w.position.length / 3;
  }
  return new Blob([header, buffer], { type: "application/octet-stream" });
}

// ---- GLB (glTF 2.0) ------------------------------------------------------------
function vertexNormals(position, index) {
  const normal = new Float32Array(position.length);
  for (let t = 0; t < index.length; t += 3) {
    const a = index[t] * 3, b = index[t + 1] * 3, c = index[t + 2] * 3;
    const ux = position[b] - position[a], uy = position[b + 1] - position[a + 1], uz = position[b + 2] - position[a + 2];
    const vx = position[c] - position[a], vy = position[c + 1] - position[a + 1], vz = position[c + 2] - position[a + 2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx; // 長さが面積に比例するので、大きい面ほど効く
    for (const v of [a, b, c]) {
      normal[v] += nx;
      normal[v + 1] += ny;
      normal[v + 2] += nz;
    }
  }
  for (let v = 0; v < normal.length; v += 3) {
    const length = Math.hypot(normal[v], normal[v + 1], normal[v + 2]) || 1;
    normal[v] /= length;
    normal[v + 1] /= length;
    normal[v + 2] /= length;
  }
  return normal;
}

export function toGlb(parts, title = "") {
  const json = {
    asset: { version: "2.0", generator: "Part Peek" },
    scene: 0,
    scenes: [{ name: title, nodes: [0] }],
    // glTF は Y が上でメートル単位。Z が上の mm から変換する: (x, y, z) → (x, z, -y) × 0.001
    nodes: [{ name: title || "model", children: [], matrix: [0.001, 0, 0, 0, 0, 0, -0.001, 0, 0, 0.001, 0, 0, 0, 0, 0, 1] }],
    meshes: [],
    materials: [],
    accessors: [],
    bufferViews: [],
    buffers: [{ byteLength: 0 }],
  };
  const chunks = [];
  let length = 0;
  const addView = (array, target) => {
    const bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
    json.bufferViews.push({ buffer: 0, byteOffset: length, byteLength: bytes.length, target });
    chunks.push(bytes);
    length += bytes.length;
    const pad = (4 - (length % 4)) % 4;
    if (pad) {
      chunks.push(new Uint8Array(pad));
      length += pad;
    }
    return json.bufferViews.length - 1;
  };
  const materialOf = new Map();
  for (const [i, part] of parts.entries()) {
    if (!part.index.length) continue;
    const position = part.position;
    const normal = part.normal || vertexNormals(position, part.index);
    const min = [Infinity, Infinity, Infinity];
    const max = [-Infinity, -Infinity, -Infinity];
    for (let v = 0; v < position.length; v += 3) {
      for (let k = 0; k < 3; k++) {
        if (position[v + k] < min[k]) min[k] = position[v + k];
        if (position[v + k] > max[k]) max[k] = position[v + k];
      }
    }
    const key = part.color.map((c) => c.toFixed(4)).join(",");
    if (!materialOf.has(key)) {
      materialOf.set(key, json.materials.length);
      json.materials.push({ pbrMetallicRoughness: { baseColorFactor: [...part.color, 1], metallicFactor: 0.1, roughnessFactor: 0.6 }, doubleSided: true });
    }
    const first = json.accessors.length;
    json.accessors.push(
      { bufferView: addView(position, 34962), componentType: 5126, count: position.length / 3, type: "VEC3", min, max },
      { bufferView: addView(normal, 34962), componentType: 5126, count: normal.length / 3, type: "VEC3" },
      { bufferView: addView(part.index, 34963), componentType: 5125, count: part.index.length, type: "SCALAR" },
    );
    json.meshes.push({ name: part.name || `Part ${i + 1}`, primitives: [{ attributes: { POSITION: first, NORMAL: first + 1 }, indices: first + 2, material: materialOf.get(key) }] });
    json.nodes.push({ name: part.name || `Part ${i + 1}`, mesh: json.meshes.length - 1 });
    json.nodes[0].children.push(json.nodes.length - 1);
  }
  json.buffers[0].byteLength = length;

  let text = encoder.encode(JSON.stringify(json));
  const pad = (4 - (text.length % 4)) % 4;
  if (pad) {
    const padded = new Uint8Array(text.length + pad).fill(0x20); // JSON の詰め物は空白
    padded.set(text);
    text = padded;
  }
  const head = new DataView(new ArrayBuffer(20));
  head.setUint32(0, 0x46546c67, true); // "glTF"
  head.setUint32(4, 2, true);
  head.setUint32(8, 12 + 8 + text.length + 8 + length, true);
  head.setUint32(12, text.length, true);
  head.setUint32(16, 0x4e4f534a, true); // "JSON"
  const binHead = new DataView(new ArrayBuffer(8));
  binHead.setUint32(0, length, true);
  binHead.setUint32(4, 0x004e4942, true); // "BIN"
  return new Blob([head, text, binHead, ...chunks], { type: "model/gltf-binary" });
}

// ---- 3MF (zip の中に XML) -------------------------------------------------------
let crcTable = null;
function crc32(bytes, crc = 0) {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c;
    }
  }
  crc = ~crc;
  for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return ~crc >>> 0;
}

async function deflate(blob) {
  if (typeof CompressionStream !== "function") return null;
  return new Uint8Array(await new Response(blob.stream().pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer());
}

// files: [{ name, parts: [Uint8Array, …] }] を zip にまとめる
export async function zip(files) {
  const out = [];
  const central = [];
  let offset = 0;
  for (const file of files) {
    const name = encoder.encode(file.name);
    let crc = 0;
    let size = 0;
    for (const part of file.parts) {
      crc = crc32(part, crc);
      size += part.length;
    }
    const packed = await deflate(new Blob(file.parts));
    const method = packed ? 8 : 0;
    const data = packed ? [packed] : file.parts;
    const packedSize = packed ? packed.length : size;
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true);
    local.setUint16(4, 20, true);
    local.setUint16(6, 0x0800, true); // 名前は UTF-8
    local.setUint16(8, method, true);
    local.setUint32(10, 0x00210000, true); // 日時は 1980-01-01 固定 (同じ中身なら同じファイルになる)
    local.setUint32(14, crc, true);
    local.setUint32(18, packedSize, true);
    local.setUint32(22, size, true);
    local.setUint16(26, name.length, true);
    out.push(local, name, ...data);
    const entry = new DataView(new ArrayBuffer(46));
    entry.setUint32(0, 0x02014b50, true);
    entry.setUint16(4, 20, true);
    entry.setUint16(6, 20, true);
    entry.setUint16(8, 0x0800, true);
    entry.setUint16(10, method, true);
    entry.setUint32(12, 0x00210000, true);
    entry.setUint32(16, crc, true);
    entry.setUint32(20, packedSize, true);
    entry.setUint32(24, size, true);
    entry.setUint16(28, name.length, true);
    entry.setUint32(42, offset, true);
    central.push(entry, name);
    offset += 30 + name.length + packedSize;
  }
  const centralSize = central.reduce((n, c) => n + c.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, centralSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...out, ...central, end]);
}

export async function to3mf(parts, title = "") {
  const chunks = [
    '<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="en-US" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">\n',
    ` <metadata name="Title">${xml(title)}</metadata>\n <metadata name="Application">Part Peek</metadata>\n <resources>\n`,
    '  <basematerials id="1">\n',
    ...parts.map((p, i) => `   <base name="${xml(p.name || `Part ${i + 1}`)}" displaycolor="#${p.color.map((c) => hex2(srgbByte(c))).join("")}" />\n`),
    "  </basematerials>\n",
  ];
  const ids = [];
  for (const [i, part] of parts.entries()) {
    const { position, index } = weld(part.position, part.index);
    if (!index.length) continue;
    const id = i + 2;
    ids.push(id);
    const lines = [`  <object id="${id}" type="model" name="${xml(part.name || `Part ${i + 1}`)}" pid="1" pindex="${i}">\n   <mesh>\n    <vertices>\n`];
    for (let v = 0; v < position.length; v += 3) lines.push(`     <vertex x="${num(position[v])}" y="${num(position[v + 1])}" z="${num(position[v + 2])}" />\n`);
    lines.push("    </vertices>\n    <triangles>\n");
    for (let t = 0; t < index.length; t += 3) lines.push(`     <triangle v1="${index[t]}" v2="${index[t + 1]}" v3="${index[t + 2]}" />\n`);
    lines.push("    </triangles>\n   </mesh>\n  </object>\n");
    chunks.push(lines.join(""));
  }
  chunks.push(" </resources>\n <build>\n", ...ids.map((id) => `  <item objectid="${id}" />\n`), " </build>\n</model>\n");

  const text = (s) => [encoder.encode(s)];
  const blob = await zip([
    {
      name: "[Content_Types].xml",
      parts: text(
        '<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
          '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml" />' +
          '<Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml" /></Types>',
      ),
    },
    {
      name: "_rels/.rels",
      parts: text(
        '<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
          '<Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel" /></Relationships>',
      ),
    },
    { name: "3D/3dmodel.model", parts: chunks.map((c) => encoder.encode(c)) },
  ]);
  return new Blob([blob], { type: "model/3mf" });
}

// id: EXPORT_FORMATS の id。Blob を返す
export async function exportModel(id, parts, title) {
  switch (id) {
    case "stl":
      return toStlBinary(parts, title);
    case "stl-ascii":
      return toStlAscii(parts, title);
    case "obj":
      return toObj(parts, title);
    case "ply":
      return toPly(parts);
    case "glb":
      return toGlb(parts, title);
    case "3mf":
      return to3mf(parts, title);
    default:
      throw new Error(`unknown format: ${id}`);
  }
}
