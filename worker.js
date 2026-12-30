// 3D CAD ファイル (STEP, IGES, BREP) の読み込み。時間がかかるので、画面とは別のスレッドで動かす。
// 読み込みは occt-import-js (OpenCascade を WebAssembly にしたもの。LGPL-2.1) に任せ、
// ここでは結果を画面に渡しやすい形 (型付き配列) に直し、寸法・体積・面の境界線を計算する。
importScripts("vendor/occt/occt-import-js.js");

let occtPromise = null;
function getOcct() {
  // print / printErr: ライブラリが出す経過の文字は使わないので捨てる
  occtPromise ??= occtimportjs({ locateFile: (file) => `vendor/occt/${file}`, print: () => {}, printErr: () => {} });
  return occtPromise;
}

// 曲面を三角形に分けるときの細かさ。linearDeflection は全体の大きさに対する割合
const QUALITY = {
  standard: null, // ライブラリの既定 (0.001, 0.5)
  fine: { linearDeflectionType: "bounding_box_ratio", linearDeflection: 0.0004, angularDeflection: 0.3 },
  finest: { linearDeflectionType: "bounding_box_ratio", linearDeflection: 0.00015, angularDeflection: 0.15 },
};

const EXT_FORMAT = { step: "step", stp: "step", stpz: "step", p21: "step", iges: "iges", igs: "iges", brep: "brep", brp: "brep" };

class ReadError extends Error {
  constructor(code, detail = "") {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

async function gunzip(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// 中身の先頭から形式を見分ける。分からなければ拡張子で決める
function detectFormat(name, bytes) {
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 400));
  if (head.includes("ISO-10303-21")) return "step";
  if (/^\s*(DBRep_DrawableShape|CASCADE Topology)/.test(head)) return "brep";
  const ext = name.includes(".") ? name.split(".").pop().toLowerCase() : "";
  if (EXT_FORMAT[ext]) return EXT_FORMAT[ext];
  if (head.length >= 80 && head[72] === "S" && /^\s*1\s*$/.test(head.slice(73, 80))) return "iges"; // IGES は 80 桁固定、73 桁目が区分
  return null;
}

// ---- STEP の見出し (作成したソフト、規格の版など) ------------------------------
// 'abc', ('a','b'), $ などの並びを配列にする。文字列の中の '' は ' 1 個
function parseArgs(text, start) {
  const stack = [[]];
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "(") {
      const list = [];
      stack[stack.length - 1].push(list);
      stack.push(list);
      i++;
    } else if (ch === ")") {
      stack.pop();
      i++;
      if (stack.length === 1) break;
    } else if (ch === "'") {
      let value = "";
      i++;
      while (i < text.length) {
        if (text[i] === "'") {
          if (text[i + 1] === "'") {
            value += "'";
            i += 2;
            continue;
          }
          break;
        }
        value += text[i++];
      }
      i++;
      stack[stack.length - 1].push(value);
    } else {
      i++;
    }
  }
  return stack[0][0] || [];
}

// STEP の文字列の中の \X2\....\X0\ (UTF-16 の 16 進) と \X\HH を読める字に戻す
function decodeStepString(s) {
  return String(s)
    .replace(/\\X2\\([0-9A-F]+)\\X0\\/g, (_, hex) => hex.replace(/.{4}/g, (h) => String.fromCharCode(parseInt(h, 16))))
    .replace(/\\X\\([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\\\/g, "\\")
    .trim();
}

const SCHEMAS = [
  [/AP242/i, "AP242"],
  [/AP214|AUTOMOTIVE_DESIGN/i, "AP214"],
  [/AP203|CONFIG_CONTROL_DESIGN|CONFIGURATION_CONTROL_3D_DESIGN/i, "AP203"],
];

// 組立品の STEP には、形を持たず、部品のファイルの名前だけが書いてあるものがある (外部参照)。その名前を集める
function externalFiles(bytes) {
  const text = new TextDecoder("latin1").decode(bytes.subarray(0, 4 << 20));
  const names = new Set();
  for (const [, name] of text.matchAll(/DOCUMENT_FILE\s*\(\s*'([^']+)'/g)) names.add(decodeStepString(name).split(/[\\/]/).pop());
  return [...names].filter(Boolean);
}

// 形がなかったときの理由
function emptyError(format, data) {
  const files = format === "step" ? externalFiles(data) : [];
  return files.length ? new ReadError("external", files.slice(0, 4).join(", ") + (files.length > 4 ? ", …" : "")) : new ReadError("empty");
}

function stepHeader(bytes) {
  const text = new TextDecoder("utf-8").decode(bytes.subarray(0, 65536));
  const end = text.indexOf("ENDSEC");
  const header = end > 0 ? text.slice(0, end) : text;
  const info = {};
  const nameAt = header.search(/FILE_NAME\s*\(/);
  if (nameAt >= 0) {
    const args = parseArgs(header, header.indexOf("(", nameAt));
    const str = (v) => (typeof v === "string" ? decodeStepString(v) : "");
    const list = (v) => (Array.isArray(v) ? v.map(str).filter(Boolean).join(", ") : str(v));
    const clean = (v) => (v && !/^(none|unknown|unspecified|-|\?)$/i.test(v) ? v : "");
    info.created = clean(str(args[1]));
    info.author = clean(list(args[2]));
    info.organization = clean(list(args[3]));
    // 6 番目が作成したソフトの名前。「UG」「UNIX」のように短くて分かりにくいときは、5 番目 (変換ソフトの名前) を使う
    const system = clean(str(args[5]));
    const preprocessor = clean(str(args[4]));
    info.software = system.length >= 6 || !preprocessor ? system : preprocessor;
  }
  const schemaAt = header.search(/FILE_SCHEMA\s*\(/);
  if (schemaAt >= 0) {
    const schema = parseArgs(header, header.indexOf("(", schemaAt)).flat(3).join(" ");
    info.schema = SCHEMAS.find(([re]) => re.test(schema))?.[1] || "";
  }
  return info;
}

// ---- 形の計算 ----------------------------------------------------------------
// 1 つの面 (CAD の面) の中で、1 つの三角形にしか使われていない辺が、その面の輪郭
function faceBoundary(index, first, last, vertexCount, out) {
  const count = (last - first + 1) * 3;
  if (count <= 0) return;
  const keys = new Float64Array(count);
  let n = 0;
  for (let t = first; t <= last; t++) {
    const a = index[t * 3];
    const b = index[t * 3 + 1];
    const c = index[t * 3 + 2];
    keys[n++] = a < b ? a * vertexCount + b : b * vertexCount + a;
    keys[n++] = b < c ? b * vertexCount + c : c * vertexCount + b;
    keys[n++] = c < a ? c * vertexCount + a : a * vertexCount + c;
  }
  keys.sort();
  for (let i = 0; i < count; ) {
    let j = i + 1;
    while (j < count && keys[j] === keys[i]) j++;
    if (j - i === 1) {
      const lo = Math.floor(keys[i] / vertexCount);
      out.push(lo, keys[i] - lo * vertexCount);
    }
    i = j;
  }
}

function measureMesh(position, index, faceRanges) {
  const vertexCount = position.length / 3;
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < position.length; i += 3) {
    for (let k = 0; k < 3; k++) {
      const v = position[i + k];
      if (v < min[k]) min[k] = v;
      if (v > max[k]) max[k] = v;
    }
  }

  // 体積は、各三角形と基準点が作る四面体の符号つき体積の合計。誤差を減らすため、基準点は箱の中心にする
  const cx = (min[0] + max[0]) / 2;
  const cy = (min[1] + max[1]) / 2;
  const cz = (min[2] + max[2]) / 2;
  let area = 0;
  let volume = 0;
  for (let t = 0; t < index.length; t += 3) {
    const a = index[t] * 3;
    const b = index[t + 1] * 3;
    const c = index[t + 2] * 3;
    const ax = position[a] - cx, ay = position[a + 1] - cy, az = position[a + 2] - cz;
    const bx = position[b] - cx, by = position[b + 1] - cy, bz = position[b + 2] - cz;
    const dx = position[c] - cx, dy = position[c + 1] - cy, dz = position[c + 2] - cz;
    const nx = (by - ay) * (dz - az) - (bz - az) * (dy - ay);
    const ny = (bz - az) * (dx - ax) - (bx - ax) * (dz - az);
    const nz = (bx - ax) * (dy - ay) - (by - ay) * (dx - ax);
    area += Math.sqrt(nx * nx + ny * ny + nz * nz) / 2;
    volume += (ax * (by * dz - bz * dy) + ay * (bz * dx - bx * dz) + az * (bx * dy - by * dx)) / 6;
  }

  // 面の輪郭線
  const pairs = [];
  for (let f = 0; f < faceRanges.length; f += 2) faceBoundary(index, faceRanges[f], faceRanges[f + 1], vertexCount, pairs);
  const edges = new Float32Array(pairs.length * 3);
  for (let i = 0; i < pairs.length; i++) {
    edges[i * 3] = position[pairs[i] * 3];
    edges[i * 3 + 1] = position[pairs[i] * 3 + 1];
    edges[i * 3 + 2] = position[pairs[i] * 3 + 2];
  }

  // 閉じた立体かどうか。隣り合う面は輪郭の線分を共有するので、どの線分も偶数回現れれば閉じている。
  // 閉じていない形 (面だけのデータなど) の体積は意味がないので出さない
  const size = Math.max(max[0] - min[0], max[1] - min[1], max[2] - min[2]) || 1;
  const q = 1 / (size * 1e-6);
  const seen = new Map();
  for (let i = 0; i < pairs.length; i += 2) {
    const a = pairs[i] * 3;
    const b = pairs[i + 1] * 3;
    const ka = `${Math.round(position[a] * q)},${Math.round(position[a + 1] * q)},${Math.round(position[a + 2] * q)}`;
    const kb = `${Math.round(position[b] * q)},${Math.round(position[b + 1] * q)},${Math.round(position[b + 2] * q)}`;
    if (ka === kb) continue; // つぶれた線分
    const key = ka < kb ? `${ka}|${kb}` : `${kb}|${ka}`;
    seen.set(key, (seen.get(key) || 0) + 1);
  }
  let closed = index.length > 0;
  for (const n of seen.values()) {
    if (n % 2) {
      closed = false;
      break;
    }
  }

  return { min, max, area, volume: closed ? Math.abs(volume) : null, closed, edges };
}

function convert(result, format) {
  const transfer = [];
  const meshes = result.meshes.map((m) => {
    const source = m.attributes.position.array; // 倍精度のまま計算に使う
    const index = new Uint32Array(m.index.array);
    const faceCount = m.brep_faces.length;
    const faceRanges = new Int32Array(faceCount * 2); // [最初の三角形, 最後の三角形] の並び。三角形のない面は 最後 < 最初
    let faceColors = null;
    let missing = 0; // 三角形に分けられなかった面の数 (元の形が壊れている場合など)。その面は表示も書き出しもできない
    for (let f = 0; f < faceCount; f++) {
      const face = m.brep_faces[f];
      if (face.last < face.first) missing++;
      faceRanges[f * 2] = face.first;
      faceRanges[f * 2 + 1] = face.last;
      // IGES では色のない面が黒 (0,0,0) で返るので、黒は「色なし」として扱う
      const color = face.color && !(format === "iges" && face.color[0] + face.color[1] + face.color[2] === 0) ? face.color : null;
      if (color) {
        faceColors ??= new Float32Array(faceCount * 3).fill(NaN);
        faceColors.set(color, f * 3);
      }
    }
    const stats = measureMesh(source, index, faceRanges);
    const position = new Float32Array(source);
    const normal = m.attributes.normal ? new Float32Array(m.attributes.normal.array) : null;
    const color = m.color && !(format === "iges" && m.color[0] + m.color[1] + m.color[2] === 0) ? [m.color[0], m.color[1], m.color[2]] : null;
    const { edges, ...numbers } = stats;
    transfer.push(position.buffer, index.buffer, edges.buffer, faceRanges.buffer);
    if (normal) transfer.push(normal.buffer);
    if (faceColors) transfer.push(faceColors.buffer);
    return {
      name: m.name || "",
      color,
      position,
      normal,
      index,
      edges,
      faceRanges,
      faceColors,
      triangles: index.length / 3,
      faces: faceCount,
      missing,
      ...numbers,
    };
  });
  return { result: { format, root: result.root, meshes }, transfer };
}

async function read({ name, bytes, quality }) {
  let data = new Uint8Array(bytes);
  if (data[0] === 0x1f && data[1] === 0x8b) {
    try {
      data = await gunzip(data); // .stpZ など、圧縮された STEP
    } catch {
      throw new ReadError("unreadable");
    }
  }
  const format = detectFormat(name, data);
  if (!format) throw new ReadError("unsupported", name.includes(".") ? name.split(".").pop().toLowerCase() : "");
  const header = format === "step" ? stepHeader(data) : {};

  let raw;
  const started = performance.now();
  try {
    const occt = await getOcct();
    raw = occt.ReadFile(format, data, QUALITY[quality] || null);
  } catch (e) {
    // 途中で止まった場合 (メモリ不足など) は、ライブラリを作り直さないと次が動かない
    occtPromise = null;
    const text = String(e?.message || e);
    throw new ReadError(/memory|allocat|out of bounds/i.test(text) ? "too_big" : "unreadable", text.slice(0, 200));
  }
  if (!raw?.success) throw new ReadError("unreadable");
  if (!raw.meshes.length) throw emptyError(format, data);
  const { result, transfer } = convert(raw, format);
  if (!result.meshes.some((m) => m.triangles > 0)) throw emptyError(format, data);
  result.header = header;
  result.bytes = data.length;
  result.ms = Math.round(performance.now() - started);
  return { result, transfer };
}

self.onmessage = async ({ data }) => {
  const { id, type, payload } = data;
  try {
    if (type === "warm") {
      await getOcct();
      self.postMessage({ id, ok: true, result: true });
    } else if (type === "read") {
      const { result, transfer } = await read(payload);
      self.postMessage({ id, ok: true, result }, transfer);
    } else {
      throw new ReadError("unknown_request", type);
    }
  } catch (e) {
    if (type === "warm") occtPromise = null;
    self.postMessage({ id, ok: false, code: e.code || "engine_failed", detail: e.detail || String(e?.message || e).slice(0, 200) });
  }
};
