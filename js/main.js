// 画面全体の動き。ファイルを開く、一覧、部品の木、情報の表示、書き出し。
import { APP_NAME, APP_VERSION, STORE_URL } from "./config.js";
import { cssColor, partColors } from "./colors.js";
import { engine } from "./engine.js";
import { EXPORT_FORMATS, exportModel } from "./exporters.js";
import { license } from "./store.js";
import { Viewer3D } from "./viewer3d.js";

const $ = (id) => document.getElementById(id);
const fmt = (n, digits = 0) => n.toLocaleString("en-US", { maximumFractionDigits: digits });
const plural = (n, word, many = `${word}s`) => `${fmt(n)} ${n === 1 ? word : many}`;
const extOf = (name) => (name.includes(".") ? name.split(".").pop().toLowerCase() : "");
const baseOf = (name) => (name.includes(".") ? name.slice(0, name.lastIndexOf(".")) : name);

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (key === "class") node.className = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (value === true) node.setAttribute(key, "");
    else if (value !== false && value != null) node.setAttribute(key, value);
  }
  node.append(...children.flat(Infinity).filter((c) => c != null && c !== false));
  return node;
}

function readSetting(key, fallback) {
  try {
    return localStorage.getItem(key) || fallback;
  } catch {
    return fallback;
  }
}

function writeSetting(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // 保存できない環境では覚えないだけ
  }
}

const READABLE = ["step", "stp", "stpz", "p21", "iges", "igs", "brep", "brp"];
const FORMAT_NAMES = { step: "STEP", iges: "IGES", brep: "BREP (OpenCascade)" };

const MESSAGES = {
  unsupported: (d) => (d ? `“.${d}” files aren't supported.` : "This kind of file isn't supported."),
  unreadable: () => "This file couldn't be read. It may be damaged, or it isn't a STEP, IGES or BREP file.",
  empty: () => "This file doesn't contain any 3D shapes that can be shown.",
  external: (d) => `This file is an assembly that only points to other files (${d}). Open those part files instead.`,
  too_big: () => "This file is too large or too complex to open here.",
  engine_failed: () => "The file reader stopped unexpectedly. The file may be too large. Please try again.",
};
const explain = (e) => (MESSAGES[e?.code] ? MESSAGES[e.code](e.detail) : "Something went wrong. Please try again.");

// ---- 状態 ------------------------------------------------------------------
const state = {
  files: [], // { id, name, path, load(), failed, summary }
  activeId: null,
  model: null, // worker.js が返した内容
  colors: [], // 部品ごとの色
  autoColored: false,
  visible: new Uint8Array(0), // 部品ごと。1 = 表示
  tree: [], // いちばん上の階層の項目
  leafOf: [], // 部品の番号 → 木の項目
  selected: null, // 選んでいる木の項目
  quality: "standard",
  unit: readSetting("partpeek.unit", "mm") === "in" ? "in" : "mm",
  timing: {},
};

const NO_3D = "This device can't show 3D graphics (WebGL is turned off or not supported), so files can't be opened here.";
let viewer = null;
try {
  viewer = new Viewer3D($("canvas"), {
    labelEl: $("measure-label"),
    onSelect: (part) => selectItem(part == null ? null : state.leafOf[part], { reveal: true }),
    onMeasure: (result, count) => renderMeasure(result, count),
  });
} catch {
  // 3D を描く仕組みが使えない PC (古い PC、リモート接続の一部など)。黙って動かないより、理由を出す
  setTimeout(() => toast(NO_3D, "error", 0));
}

// 読み込みの仕組み (約 8 MB) は、最初のファイルを待たせないよう起動のときに用意しておく
const engineReady = engine.warm().then(() => {
  state.timing.ready = Math.round(performance.now()); // 起動にかかった時間 (動作確認用)
});
engineReady.catch(() => toast("The app couldn't start. Please close it and open it again.", "error", 0));

// ---- 数の書き方 ----------------------------------------------------------------
const INCH = 25.4;
function formatLength(mm) {
  return state.unit === "in" ? `${fmt(mm / INCH, 3)} in` : `${fmt(mm, Math.abs(mm) < 100 ? 2 : 1)} mm`;
}

function formatSize(min, max) {
  const inch = state.unit === "in";
  const parts = [0, 1, 2].map((k) => {
    const v = max[k] - min[k];
    return inch ? fmt(v / INCH, 3) : fmt(v, v < 100 ? 2 : 1);
  });
  return `${parts.join(" × ")} ${inch ? "in" : "mm"}`;
}

function formatArea(mm2) {
  if (state.unit === "in") return `${fmt(mm2 / INCH ** 2, 3)} in²`;
  if (mm2 >= 1e6) return `${fmt(mm2 / 1e6, 3)} m²`;
  if (mm2 >= 1000) return `${fmt(mm2 / 100, 2)} cm²`;
  return `${fmt(mm2, 2)} mm²`;
}

function formatVolume(mm3) {
  if (state.unit === "in") return `${fmt(mm3 / INCH ** 3, 3)} in³`;
  if (mm3 >= 1e9) return `${fmt(mm3 / 1e9, 3)} m³`;
  if (mm3 >= 1000) return `${fmt(mm3 / 1000, 2)} cm³`;
  return `${fmt(mm3, 2)} mm³`;
}

// 部品の集まりの寸法、面積、体積
function summarize(indices) {
  const min = [Infinity, Infinity, Infinity];
  const max = [-Infinity, -Infinity, -Infinity];
  const total = { parts: indices.length, faces: 0, triangles: 0, area: 0, volume: 0, open: 0, missing: 0 };
  for (const i of indices) {
    const m = state.model.meshes[i];
    for (let k = 0; k < 3; k++) {
      min[k] = Math.min(min[k], m.min[k]);
      max[k] = Math.max(max[k], m.max[k]);
    }
    total.faces += m.faces;
    total.triangles += m.triangles;
    total.missing += m.missing;
    total.area += m.area;
    if (m.volume == null) total.open++;
    else total.volume += m.volume;
  }
  return { ...total, min, max };
}

// ---- 知らせ、待ち表示 --------------------------------------------------------
function toast(message, kind = "info", ms = 6000) {
  const node = el("div", { class: `toast ${kind}`, role: kind === "error" ? "alert" : "status" }, message);
  $("toasts").append(node);
  if (ms) setTimeout(() => node.remove(), ms);
}

// 大きなファイルは開くのに数十秒かかることがある。止まったように見えないよう、5 秒を過ぎたら経過時間を出す
let busyCount = 0;
function busy(text) {
  busyCount++;
  $("busy-text").textContent = text;
  $("busy").hidden = false;
  const started = performance.now();
  const timer = setInterval(() => {
    const seconds = Math.round((performance.now() - started) / 1000);
    if (seconds >= 5) $("busy-text").textContent = `${text} (${seconds} s)`;
  }, 1000);
  return () => {
    clearInterval(timer);
    if (--busyCount === 0) $("busy").hidden = true;
  };
}

// ---- ファイルの一覧 ----------------------------------------------------------
let nextId = 1;
const entryFromFile = (file, path = file.name) => ({ id: nextId++, name: file.name, path, load: () => file.arrayBuffer() });
const entryFromHandle = (handle, path = handle.name) => ({
  id: nextId++,
  name: handle.name,
  path,
  load: async () => (await handle.getFile()).arrayBuffer(),
});
function entryFromUrl(url) {
  const name = decodeURIComponent(new URL(url, location.href).pathname.split("/").pop());
  return {
    id: nextId++,
    name,
    path: name,
    load: async () => {
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.arrayBuffer();
    },
  };
}

const isReadable = (name) => READABLE.includes(extOf(name));

// フォルダの中の CAD ファイルを集める (下の階層も 4 段まで)
async function collectFolder(dir, prefix = "", depth = 0, out = []) {
  for await (const handle of dir.values()) {
    if (out.length >= 5000) break;
    if (handle.kind === "file") {
      if (isReadable(handle.name)) out.push(entryFromHandle(handle, prefix + handle.name));
    } else if (depth < 4) {
      await collectFolder(handle, `${prefix}${handle.name}/`, depth + 1, out);
    }
  }
  return out;
}

// entries を一覧に加えて、最初の 1 件を開く。
// explicit: 利用者が名指しで選んだファイル。拡張子が違っても中身を見て開いてみる (フォルダの場合は拡張子で選ぶ)
function addEntries(entries, { replace = false, explicit = true } = {}) {
  if (!viewer) {
    toast(NO_3D, "error");
    return;
  }
  const ok = explicit ? entries : entries.filter((e) => isReadable(e.name));
  if (!ok.length) {
    if (!explicit) toast("No STEP, IGES or BREP files were found in that folder.");
    return;
  }
  state.files = replace ? ok : [...state.files, ...ok];
  renderFileList();
  openEntry(ok[0]);
}

function renderFileList() {
  const many = state.files.length > 1;
  $("files").hidden = !many;
  $("btn-batch").hidden = !many;
  $("files-count").textContent = plural(state.files.length, "file");
  $("file-list").replaceChildren(
    ...state.files.map((entry) => {
      const item = el(
        "li",
        { "data-id": entry.id, title: entry.path, tabindex: "0", onclick: () => openEntry(entry) },
        el("div", { class: "file-name" }, entry.name),
        el("div", { class: "file-sub" }),
      );
      item.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          openEntry(entry);
        }
      });
      return item;
    }),
  );
  for (const entry of state.files) updateFileItem(entry);
  updateSide();
}

function updateFileItem(entry) {
  const item = $("file-list").querySelector(`[data-id="${entry.id}"]`);
  if (!item) return;
  item.classList.toggle("active", entry.id === state.activeId);
  item.classList.toggle("failed", !!entry.failed);
  item.querySelector(".file-sub").textContent = entry.failed ? "Can't be opened" : entry.summary || extOf(entry.name).toUpperCase();
}

function updateSide() {
  $("side").hidden = !state.model && state.files.length < 2;
}

// ---- 開く --------------------------------------------------------------------
// 続けて何件も選ばれたときに、最後に選ばれたものが必ず表示されるよう、1 件ずつ順に処理する
let openChain = Promise.resolve();
let latestOpen = 0;

function openEntry(entry, { keepView = false } = {}) {
  const ticket = ++latestOpen;
  openChain = openChain.then(async () => {
    if (ticket !== latestOpen) return; // もう別のファイルが選ばれている
    const done = busy(`Opening ${entry.name}… Large files can take a while.`);
    try {
      const started = performance.now();
      const model = await engine.read(entry.name, await entry.load(), state.quality);
      state.timing.lastOpen = Math.round(performance.now() - started);
      showModel(entry, model, { keepView });
    } catch (e) {
      entry.failed = true;
      updateFileItem(entry);
      toast(`${entry.name}: ${e.code ? explain(e) : "The file couldn't be read from disk."}`, "error");
    } finally {
      done();
    }
  });
  return openChain;
}

// OpenCascade 系のソフト (FreeCAD など) は、名前のない部品に「Open CASCADE STEP translator 7.9 1」のような
// 仮の名前を付けて書き出す。利用者には意味がないので、名前なしとして扱う
const cleanName = (name) => (/^Open CASCADE (STEP|IGES) translator/i.test(name || "") ? "" : (name || "").trim());

function cleanNames(model) {
  for (const m of model.meshes) m.name = cleanName(m.name);
  const walk = (node) => {
    node.name = cleanName(node.name);
    node.children.forEach(walk);
  };
  walk(model.root);
}

function showModel(entry, model, { keepView = false } = {}) {
  cleanNames(model);
  const previous = state.activeId;
  const same = keepView && previous === entry.id && state.model && state.model.meshes.length === model.meshes.length;
  state.model = model;
  state.activeId = entry.id;
  entry.failed = false;
  const { colors, auto } = partColors(model.meshes);
  state.colors = colors;
  state.autoColored = auto;
  state.visible = same ? state.visible : new Uint8Array(model.meshes.length).fill(1);
  const all = summarize(model.meshes.map((_, i) => i));
  entry.summary = `${formatSize(all.min, all.max)} · ${plural(model.meshes.length, "part")}`;

  const old = state.files.find((f) => f.id === previous);
  if (old) updateFileItem(old);
  updateFileItem(entry);
  $("file-list").querySelector(".active")?.scrollIntoView({ block: "nearest" });

  $("empty").hidden = true;
  $("viewbar").hidden = false;
  $("info").hidden = false;
  for (const b of document.querySelectorAll(".needs-model")) b.disabled = false;
  document.title = `${entry.name} — ${APP_NAME}`;

  viewer.setModel(model.meshes, colors, { keepView: same });
  state.selected = null;
  buildTree();
  updateSide();
  renderInfo();
}

// 細かさを変えたときなど、いまのファイルを読み直す
function reloadActive() {
  const entry = state.files.find((f) => f.id === state.activeId);
  if (entry) openEntry(entry, { keepView: true });
}

// ---- 部品の木 ----------------------------------------------------------------
let nextItem = 1;

// ファイルの階層 (組立品 → 部品) を、画面に出す項目にする。形を持たない枝は捨てる
function toItem(node, parent) {
  const meshes = state.model.meshes;
  const item = { id: nextItem++, name: node.name, parent, children: [], meshes: [], expanded: false, rendered: false };
  for (const child of node.children) {
    const sub = toItem(child, item);
    if (sub) item.children.push(sub);
  }
  if (!node.children.length && node.meshes.length === 1) {
    // 形を 1 つだけ持つ末端は、そのまま 1 つの部品
    const i = node.meshes[0];
    item.name = node.name || meshes[i].name;
    item.meshes = [i];
    item.part = i;
    return item;
  }
  for (const i of node.meshes) {
    item.children.push({ id: nextItem++, name: meshes[i].name, parent: item, children: [], meshes: [i], part: i });
  }
  if (!item.children.length) return null;
  item.meshes = item.children.flatMap((c) => c.meshes);
  return item;
}

function buildTree() {
  let root = toItem(state.model.root, null);
  // 名前のない、子が 1 つだけの入れ物は飛ばす
  while (root && !root.name && root.part == null && root.children.length === 1) root = root.children[0];
  let top = [];
  if (root) top = root.name || root.part != null ? [root] : root.children;
  for (const item of top) item.parent = null;
  state.tree = top;
  state.leafOf = [];
  // 名前のない部品が 1 つだけなら、ファイルの名前で呼ぶ
  if (top.length === 1 && top[0].part != null && !top[0].name) top[0].name = baseOf(activeName());
  let unnamed = 0;
  const walk = (item) => {
    if (item.part != null) {
      state.leafOf[item.part] = item;
      if (!item.name) item.name = `Part ${++unnamed}`;
    } else if (!item.name) {
      item.name = "Assembly";
    }
    item.children.forEach(walk);
  };
  top.forEach(walk);

  const list = $("tree");
  list.replaceChildren(...top.map(renderItem));
  // 最初は 1 段目だけ開く。部品が少なければ 2 段目も
  const few = state.model.meshes.length <= 60;
  for (const item of top) {
    if (!item.children.length) continue;
    setExpanded(item, true);
    if (few) for (const child of item.children) if (child.children.length) setExpanded(child, true);
  }
  $("parts-count").textContent = plural(state.model.meshes.length, "part");
  refreshChecks();
}

function renderItem(item) {
  const hasChildren = item.children.length > 0;
  const check = el("input", { type: "checkbox", "aria-label": `Show ${item.name}` });
  check.addEventListener("change", () => setVisible(item.meshes, check.checked));
  check.addEventListener("click", (e) => e.stopPropagation());
  const twist = el("button", { class: "twist", "aria-label": "Expand", tabindex: "-1" });
  twist.addEventListener("click", (e) => {
    e.stopPropagation();
    setExpanded(item, !item.expanded);
  });
  const row = el(
    "div",
    { class: "row", tabindex: "0", title: item.name },
    hasChildren ? twist : el("span", { class: "twist-space" }),
    check,
    item.part != null ? el("span", { class: "dot", style: `background:${cssColor(state.colors[item.part])}` }) : null,
    el("span", { class: "label" }, item.name),
    hasChildren ? el("span", { class: "count" }, fmt(item.meshes.length)) : null,
  );
  row.addEventListener("click", () => selectItem(state.selected === item ? null : item));
  row.addEventListener("dblclick", () => {
    selectItem(item);
    viewer.fit(item.meshes.filter((i) => state.visible[i]));
  });
  row.addEventListener("keydown", (e) => {
    if (e.key === "Enter") selectItem(item);
    else if (e.key === "ArrowRight" && hasChildren) setExpanded(item, true);
    else if (e.key === "ArrowLeft" && hasChildren) setExpanded(item, false);
    else return;
    e.preventDefault();
  });
  item.row = row;
  item.check = check;
  item.list = hasChildren ? el("ul", { hidden: true }) : null;
  item.node = el("li", {}, row, item.list);
  return item.node;
}

// 下の階層の中身は、開いたときに初めて作る (部品が数千あっても最初の表示が遅くならない)
function setExpanded(item, expanded) {
  if (!item.list) return;
  if (expanded && !item.rendered) {
    item.list.replaceChildren(...item.children.map(renderItem));
    item.rendered = true;
    refreshChecks();
    if (state.selected) markSelected();
  }
  item.expanded = expanded;
  item.list.hidden = !expanded;
  item.row.classList.toggle("open", expanded);
}

function forEachRendered(fn, items = state.tree) {
  for (const item of items) {
    if (!item.row) continue;
    fn(item);
    if (item.rendered) forEachRendered(fn, item.children);
  }
}

function refreshChecks() {
  forEachRendered((item) => {
    const shown = item.meshes.reduce((n, i) => n + state.visible[i], 0);
    item.check.checked = shown > 0;
    item.check.indeterminate = shown > 0 && shown < item.meshes.length;
    item.row.classList.toggle("off", shown === 0);
  });
  $("btn-show-all").hidden = state.visible.every((v) => v === 1);
}

function setVisible(indices, visible) {
  for (const i of indices) state.visible[i] = visible ? 1 : 0;
  viewer.setVisible(indices, visible);
  refreshChecks();
  renderSelection();
}

function showAll() {
  setVisible(
    state.model.meshes.map((_, i) => i),
    true,
  );
}

function isolate(item) {
  const keep = new Set(item.meshes);
  const others = state.model.meshes.map((_, i) => i).filter((i) => !keep.has(i));
  for (const i of others) state.visible[i] = 0;
  viewer.setVisible(others, false);
  setVisible(item.meshes, true);
  viewer.fit(item.meshes);
}

function markSelected() {
  forEachRendered((item) => item.row.classList.toggle("selected", item === state.selected));
}

function selectItem(item, { reveal = false } = {}) {
  state.selected = item || null;
  viewer.select(item ? item.meshes : []);
  if (item && reveal) {
    // 画面でクリックして選んだ場合は、木の中のその部品が見えるところまで開く
    const chain = [];
    for (let p = item.parent; p; p = p.parent) chain.unshift(p);
    for (const p of chain) setExpanded(p, true);
  }
  markSelected();
  if (item && reveal) item.row?.scrollIntoView({ block: "nearest" });
  renderSelection();
}

// ---- 情報の欄 ----------------------------------------------------------------
function factRows(rows) {
  return el("dl", { class: "facts" }, rows.filter(Boolean).map(([k, v, tip]) => [el("dt", { title: tip }, k), el("dd", { title: tip }, v)]));
}

// 体積と表面積は三角形に分けた形から計算するので、曲面ではわずかに小さく出る (標準の細かさで 0.1% ほど)
const MESH_TIP = "Measured on the triangle mesh, so curved shapes come out slightly small. Choose a finer mesh detail for a closer value.";

function volumeText(s) {
  if (s.open === s.parts) return "— (not a closed solid)";
  return s.open ? `${formatVolume(s.volume)} (closed parts only)` : formatVolume(s.volume);
}

function renderInfo() {
  const model = state.model;
  const entry = state.files.find((f) => f.id === state.activeId);
  const all = summarize(model.meshes.map((_, i) => i));
  const h = model.header || {};
  const format = [FORMAT_NAMES[model.format], h.schema].filter(Boolean).join(" ");

  const unit = el(
    "select",
    { id: "unit-select", "aria-label": "Units" },
    el("option", { value: "mm", selected: state.unit === "mm" }, "Millimeters"),
    el("option", { value: "in", selected: state.unit === "in" }, "Inches"),
  );
  unit.addEventListener("change", () => {
    state.unit = unit.value;
    writeSetting("partpeek.unit", state.unit);
    renderInfo();
    viewer.clearMeasure();
  });

  const quality = el(
    "select",
    { id: "quality-select", "aria-label": "Mesh detail" },
    el("option", { value: "standard", selected: state.quality === "standard" }, "Standard"),
    el("option", { value: "fine", selected: state.quality === "fine" }, "Fine"),
    el("option", { value: "finest", selected: state.quality === "finest" }, "Finest"),
  );
  quality.addEventListener("change", () => {
    state.quality = quality.value;
    reloadActive();
  });

  const hint = (show, text) => (show ? el("p", { class: "hint" }, text) : "");
  $("info").replaceChildren(
    el("h2", { title: entry?.path || "" }, entry?.name || ""),
    factRows([
      ["Format", format],
      h.software && ["Created with", h.software],
      h.author && ["Author", h.author],
      h.organization && ["Organization", h.organization],
      h.created && ["Date", h.created.replace("T", " ").slice(0, 16)],
      ["Size", formatSize(all.min, all.max)],
      ["Parts", fmt(all.parts)],
      ["Faces", fmt(all.faces)],
      ["Triangles", fmt(all.triangles)],
      ["Volume", volumeText(all), MESH_TIP],
      ["Surface area", formatArea(all.area), MESH_TIP],
    ]),
    all.missing
      ? el(
          "p",
          { class: "hint warn" },
          all.missing === 1
            ? "1 face in this file couldn't be turned into a mesh and isn't shown. The file may be damaged there."
            : `${fmt(all.missing)} faces in this file couldn't be turned into a mesh and aren't shown. The file may be damaged there.`,
        )
      : "",
    hint(model.format === "brep", "BREP files don't say which unit they use. Sizes are shown as millimeters."),
    hint(state.autoColored, "This file has no colors. Parts are tinted so you can tell them apart."),
    el("h3", {}, "Settings"),
    el(
      "div",
      { class: "settings" },
      el("label", {}, el("span", {}, "Units"), unit),
      el("label", { title: "How finely curved surfaces are divided into triangles. Also used when exporting." }, el("span", {}, "Mesh detail"), quality),
    ),
    el("div", { id: "selection" }),
  );
  renderSelection();
}

function renderSelection() {
  const box = $("selection");
  if (!box) return;
  const item = state.selected;
  if (!item) {
    box.replaceChildren(el("h3", {}, "Selection"), el("p", { class: "hint" }, "Click a part in the view or in the list to see its size."));
    return;
  }
  const s = summarize(item.meshes);
  const shown = item.meshes.some((i) => state.visible[i]);
  box.replaceChildren(
    el("h3", {}, "Selection"),
    el("p", { class: "selection-name" }, item.name),
    factRows([
      item.meshes.length > 1 && ["Parts", fmt(s.parts)],
      ["Size", formatSize(s.min, s.max)],
      ["Volume", volumeText(s), MESH_TIP],
      ["Surface area", formatArea(s.area), MESH_TIP],
      ["Faces", fmt(s.faces)],
    ]),
    el(
      "div",
      { class: "selection-actions" },
      el("button", { class: "btn small", onclick: () => viewer.fit(item.meshes) }, "Zoom to"),
      el("button", { class: "btn small", onclick: () => setVisible(item.meshes, !shown) }, shown ? "Hide" : "Show"),
      el("button", { class: "btn small", onclick: () => isolate(item) }, "Isolate"),
    ),
  );
}

function renderMeasure(result, count) {
  const status = $("measure-status");
  status.hidden = !$("opt-measure").checked;
  if (!result) {
    status.textContent = count === 1 ? "Click the second point." : "Click two points on the model.";
    $("measure-label").textContent = "";
    return;
  }
  $("measure-label").textContent = formatLength(result.distance);
  status.textContent = `${formatLength(result.distance)}  ·  ΔX ${formatLength(result.dx)}  ΔY ${formatLength(result.dy)}  ΔZ ${formatLength(result.dz)}`;
}

// ---- Pro ---------------------------------------------------------------------
function updateProUi() {
  $("btn-upgrade").hidden = license.pro;
  $("pro-badge").hidden = !license.pro;
}

// アプリとして入れて使っているか (ブラウザのタブで開いているのではなく)
const installed = ["standalone", "window-controls-overlay", "minimal-ui"].some((m) => matchMedia(`(display-mode: ${m})`).matches);

function renderUpgrade() {
  const left = license.freeLeft();
  $("btn-buy").hidden = !license.storeAvailable || !license.listed;
  $("btn-buy").disabled = false;
  $("btn-buy").textContent = license.price ? `Buy Pro — ${license.price}` : "Buy Pro";
  $("link-store").hidden = license.storeAvailable || installed || !STORE_URL;
  if (STORE_URL) $("link-store").href = STORE_URL;
  $("upgrade-status").textContent = license.storeAvailable
    ? !license.listed
      ? "Pro isn't on sale yet. Please check back in a few days."
      : left
        ? `You have ${plural(left, "free export")} left.`
        : ""
    : installed
      ? `Couldn't connect to the Microsoft Store. Close the app, open it again and try once more. (${license.reason})`
      : "Pro is available in the Microsoft Store version of this app.";
}

async function showUpgrade(reason = "") {
  $("upgrade-reason").textContent = reason;
  $("upgrade-reason").hidden = !reason;
  renderUpgrade();
  $("dlg-upgrade").showModal();
  // 起動直後は Store につながらないことがあるので、つながっていなければここでもう一度試す
  if (!license.storeAvailable && installed) {
    $("upgrade-status").textContent = "Connecting to the Microsoft Store…";
    await license.init();
    updateProUi();
    if (license.pro) {
      $("dlg-upgrade").close();
      toast("Pro is unlocked.", "ok");
    } else {
      renderUpgrade();
    }
  } else if (license.storeAvailable && !license.listed) {
    // 前に確かめたときは Store に Pro が出ていなかった。その後に出ているかもしれないので確かめ直す
    await license.loadDetails();
    renderUpgrade();
  }
}

// 書き出しの前に呼ぶ。続けてよければ true
function mayExport() {
  if (license.pro || license.freeLeft() > 0) return true;
  showUpgrade("You've used your free exports.");
  return false;
}

// 書き出しが済んだあとに呼ぶ
function exported(what) {
  if (license.pro) {
    toast(what, "ok");
    return;
  }
  license.useFree();
  const left = license.freeLeft();
  toast(`${what} ${left ? `${plural(left, "free export")} left.` : "That was your last free export."}`, "ok");
}

// ---- 保存 --------------------------------------------------------------------
function download(blob, name) {
  const url = URL.createObjectURL(blob);
  el("a", { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

// 保存先を選んでもらって書く。保存したファイル名を返す。利用者がやめたら null
async function saveBlob(blob, name, description) {
  if (window.showSaveFilePicker) {
    try {
      const handle = await window.showSaveFilePicker({
        suggestedName: name,
        types: [{ description, accept: { [blob.type || "application/octet-stream"]: [`.${extOf(name)}`] } }],
      });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return handle.name;
    } catch (e) {
      if (e.name === "AbortError") return null;
      // 保存先を選ぶ画面を出せなかった場合は、下の方法 (ダウンロード) で保存する
    }
  }
  download(blob, name);
  return name;
}

// 書き出しに渡す部品の一覧。indices を省くと全部
function exportParts(model, colors, indices = null) {
  const list = indices || model.meshes.map((_, i) => i);
  return list.map((i) => {
    const m = model.meshes[i];
    return { name: m.name || state.leafOf[i]?.name || `Part ${i + 1}`, color: colors[i], position: m.position, index: m.index, normal: m.normal };
  });
}

const activeName = () => state.files.find((f) => f.id === state.activeId)?.name || "model";

async function exportAs(id) {
  if (!state.model || !mayExport()) return;
  const format = EXPORT_FORMATS.find((f) => f.id === id);
  const shown = state.model.meshes.map((_, i) => i).filter((i) => state.visible[i]);
  if (!shown.length) {
    toast("Every part is hidden. Show the parts you want to export first.", "error");
    return;
  }
  const done = busy("Converting…");
  let blob;
  try {
    await new Promise((resolve) => setTimeout(resolve, 30)); // 待ち表示を先に出す
    blob = await exportModel(id, exportParts(state.model, state.colors, shown), baseOf(activeName()));
  } catch {
    toast("This model couldn't be converted. It may be too large for this format.", "error");
    return;
  } finally {
    done();
  }
  const saved = await saveBlob(blob, `${baseOf(activeName())}.${format.ext}`, `${format.label} model`);
  if (!saved) return;
  const partial = shown.length < state.model.meshes.length ? ` (${plural(shown.length, "visible part")})` : "";
  exported(`Saved ${saved}${partial}.`);
}

async function exportImage(kind) {
  if (!state.model || !mayExport()) return;
  const blob = await viewer.snapshot({ scale: 2, transparent: kind === "png-clear" });
  const saved = await saveBlob(blob, `${baseOf(activeName())}.png`, "PNG picture");
  if (saved) exported(`Saved ${saved}.`);
}

// ---- まとめて変換 ------------------------------------------------------------
async function existsIn(dir, name) {
  try {
    await dir.getFileHandle(name);
    return true;
  } catch (e) {
    if (e.name === "NotFoundError") return false;
    if (e.name === "TypeMismatchError") return true; // 同じ名前のフォルダがある
    throw e;
  }
}

// 既にあるファイルは上書きしない。同じ名前があれば「名前 (1).stl」のようにする
async function writeUnique(dir, name, blob) {
  let candidate = name;
  for (let i = 1; await existsIn(dir, candidate); i++) candidate = `${baseOf(name)} (${i}).${extOf(name)}`;
  const handle = await dir.getFileHandle(candidate, { create: true });
  const writable = await handle.createWritable();
  await writable.write(blob);
  await writable.close();
}

function openBatch() {
  if (!license.pro) {
    showUpgrade("Converting many files at once is part of Pro.");
    return;
  }
  $("batch-summary").textContent = `${plural(state.files.length, "file")} in the list will be converted.`;
  $("batch-progress").textContent = "";
  $("batch-failed").replaceChildren();
  $("btn-batch-run").disabled = false;
  $("dlg-batch").showModal();
}

async function runBatch() {
  const format = EXPORT_FORMATS.find((f) => f.id === $("batch-format").value);
  let dir = null;
  if (window.showDirectoryPicker) {
    try {
      dir = await window.showDirectoryPicker({ mode: "readwrite", id: "converted" });
    } catch (e) {
      if (e.name === "AbortError") return;
      throw e;
    }
  }
  $("btn-batch-run").disabled = true;
  $("batch-failed").replaceChildren();
  const files = [...state.files];
  let converted = 0;
  for (const [i, entry] of files.entries()) {
    $("batch-progress").textContent = `Converting ${i + 1} of ${files.length}: ${entry.name}`;
    try {
      const model = await engine.read(entry.name, await entry.load(), state.quality);
      const blob = await exportModel(format.id, exportParts(model, partColors(model.meshes).colors), baseOf(entry.name));
      const name = `${baseOf(entry.name)}.${format.ext}`;
      if (dir) await writeUnique(dir, name, blob);
      else download(blob, name);
      converted++;
    } catch (e) {
      $("batch-failed").append(el("li", {}, `${entry.name}: ${e.code ? explain(e) : "couldn't be saved."}`));
    }
  }
  const failed = files.length - converted;
  $("batch-progress").textContent = `Done. ${plural(converted, "file")} converted${failed ? `, ${failed} skipped` : ""}.`;
  $("btn-batch-run").disabled = false;
}

// ---- メニュー ------------------------------------------------------------------
function buildFormatUi() {
  $("menu-save").replaceChildren(
    ...EXPORT_FORMATS.map((f) => el("button", { onclick: () => exportAs(f.id) }, el("b", {}, f.label), el("span", {}, f.note))),
    el("p", { class: "menu-note" }, "Hidden parts are left out."),
  );
  $("batch-format").replaceChildren(...EXPORT_FORMATS.map((f) => el("option", { value: f.id }, `${f.label} — ${f.note}`)));
}

function closeMenus(except = null) {
  for (const menu of document.querySelectorAll(".menu")) if (menu !== except) menu.hidden = true;
}

// ---- 操作の受け付け ----------------------------------------------------------
function pickFiles() {
  $("file-input").click();
}

async function pickFolder() {
  if (!window.showDirectoryPicker) {
    toast("Opening a folder isn't available in this browser. Choose the files instead.");
    return;
  }
  let dir;
  try {
    dir = await window.showDirectoryPicker({ id: "models" });
  } catch (e) {
    if (e.name !== "AbortError") toast("That folder couldn't be opened.", "error");
    return;
  }
  const done = busy("Looking for CAD files…");
  let entries;
  try {
    entries = await collectFolder(dir);
  } finally {
    done();
  }
  entries.sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: "base" }));
  addEntries(entries, { replace: true, explicit: false });
}

function setMeasure(on) {
  $("opt-measure").checked = on;
  viewer.setMeasure(on);
  $("measure-status").hidden = !on;
  if (on) renderMeasure(null, 0);
}

function updateSection() {
  const enabled = $("opt-section").checked;
  $("section-controls").hidden = !enabled;
  viewer.setSection({ enabled, axis: $("section-axis").value, position: Number($("section-pos").value) / 1000 });
}

function bind() {
  $("btn-open").onclick = pickFiles;
  $("btn-open-2").onclick = pickFiles;
  $("btn-folder").onclick = pickFolder;
  $("btn-sample").onclick = () => addEntries([entryFromUrl("samples/gear-pump.step")]);
  $("file-input").onchange = (e) => {
    const files = [...e.target.files];
    e.target.value = ""; // 同じファイルをもう一度選べるようにする
    if (files.length) addEntries(files.map((f) => entryFromFile(f)));
  };

  $("btn-batch").onclick = openBatch;
  $("btn-batch-run").onclick = () => runBatch().catch(() => toast("The files couldn't be saved to that folder.", "error"));
  $("btn-upgrade").onclick = () => showUpgrade();
  $("btn-about").onclick = () => $("dlg-about").showModal();
  $("btn-show-all").onclick = showAll;
  $("btn-buy").onclick = async () => {
    $("btn-buy").disabled = true;
    try {
      if (await license.buy()) {
        $("dlg-upgrade").close();
        updateProUi();
        toast("Thank you! Pro is unlocked.", "ok");
      } else {
        $("upgrade-status").textContent = "The purchase wasn't completed. You have not been charged.";
      }
    } catch (e) {
      $("upgrade-status").textContent = `The purchase couldn't be completed. Please try again. (${e.name})`;
    } finally {
      $("btn-buy").disabled = false;
    }
  };

  for (const button of document.querySelectorAll("[data-menu]")) {
    button.addEventListener("click", (e) => {
      e.stopPropagation();
      const menu = $(button.dataset.menu);
      closeMenus(menu);
      menu.hidden = !menu.hidden;
    });
  }
  document.addEventListener("click", () => closeMenus());
  for (const item of document.querySelectorAll("[data-image]")) item.onclick = () => exportImage(item.dataset.image);

  $("btn-fit").onclick = () => viewer.fit();
  $("view-select").onchange = (e) => {
    viewer.setView(e.target.value);
    e.target.selectedIndex = 0; // 同じ向きをもう一度選べるようにする
  };
  $("display-select").onchange = (e) => viewer.setDisplay(e.target.value);
  $("opt-ortho").onchange = (e) => viewer.setProjection(e.target.checked ? "orthographic" : "perspective");
  $("opt-section").onchange = updateSection;
  $("section-axis").onchange = updateSection;
  $("section-pos").oninput = updateSection;
  $("btn-section-flip").onclick = () => viewer.setSection({ flip: !viewer.section.flip });
  $("opt-measure").onchange = (e) => setMeasure(e.target.checked);
  $("opt-background").oninput = (e) => viewer.setBackground(e.target.value);

  // ドラッグ & ドロップ。フォルダを落とした場合は中身を集める
  let dragDepth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
  window.addEventListener("dragenter", (e) => {
    if (!hasFiles(e)) return;
    dragDepth++;
    $("drop-hint").hidden = false;
  });
  window.addEventListener("dragleave", (e) => {
    if (!hasFiles(e)) return;
    if (--dragDepth <= 0) {
      dragDepth = 0;
      $("drop-hint").hidden = true;
    }
  });
  window.addEventListener("dragover", (e) => {
    if (hasFiles(e)) e.preventDefault();
  });
  window.addEventListener("drop", async (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    $("drop-hint").hidden = true;
    const items = [...e.dataTransfer.items].filter((i) => i.kind === "file");
    if (items.length && items[0].getAsFileSystemHandle) {
      // ハンドルの取り出しは、このイベントの処理中に全部始めておく必要がある
      const handles = (await Promise.all(items.map((i) => i.getAsFileSystemHandle()))).filter(Boolean);
      const entries = [];
      let fromFolder = false;
      for (const handle of handles) {
        if (handle.kind === "file") entries.push(entryFromHandle(handle));
        else {
          fromFolder = true;
          entries.push(...(await collectFolder(handle, `${handle.name}/`)));
        }
      }
      addEntries(entries, { explicit: !fromFolder });
    } else {
      addEntries([...e.dataTransfer.files].map((f) => entryFromFile(f)));
    }
  });

  const VIEW_KEYS = { 1: "iso", 2: "front", 3: "back", 4: "left", 5: "right", 6: "top", 7: "bottom" };
  window.addEventListener("keydown", (e) => {
    if (document.querySelector("dialog[open]")) return;
    const typing = ["INPUT", "SELECT", "TEXTAREA"].includes(e.target.tagName) && e.target.type !== "range" && e.target.type !== "checkbox";
    const ctrl = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    if (ctrl && key === "o") {
      e.preventDefault();
      pickFiles();
    } else if (ctrl && key === "s") {
      e.preventDefault();
      if (state.model) {
        closeMenus();
        $("menu-save").hidden = false;
        $("menu-save").querySelector("button")?.focus();
      }
    } else if (e.key === "Escape") {
      closeMenus();
      if ($("opt-measure").checked) setMeasure(false);
      else if (state.selected) selectItem(null);
    } else if (!state.model || typing || ctrl || e.altKey) {
      return;
    } else if (key === "f" || key === "0") {
      viewer.fit();
    } else if (VIEW_KEYS[e.key]) {
      viewer.setView(VIEW_KEYS[e.key]);
    } else if (key === "+" || key === "=") {
      viewer.zoomBy(1.25);
    } else if (key === "-") {
      viewer.zoomBy(0.8);
    } else if (key === "m") {
      setMeasure(!$("opt-measure").checked);
    } else if (key === "h" && state.selected) {
      setVisible(state.selected.meshes, false);
    } else if (key === "a") {
      showAll();
    }
  });
}

// ---- 起動 --------------------------------------------------------------------
bind();
buildFormatUi();
$("about-title").textContent = `${APP_NAME} ${APP_VERSION}`;
license.init().finally(updateProUi);

// エクスプローラーでファイルをダブルクリックして起動された場合
if ("launchQueue" in window) {
  window.launchQueue.setConsumer((params) => {
    if (params.files?.length) addEntries(params.files.map((h) => entryFromHandle(h)));
  });
}

// ?open=相対パス[,相対パス…] で、同じサイトにあるファイルを開く (見本と動作確認用)
const toOpen = new URLSearchParams(location.search).get("open");
if (toOpen) {
  const urls = toOpen.split(",").filter((u) => new URL(u, location.href).origin === location.origin);
  if (urls.length) addEntries(urls.map(entryFromUrl));
}

const isLocal = ["localhost", "127.0.0.1"].includes(location.hostname);
// この PC での動作確認用に、中の部品を外から触れるようにする
if (isLocal) window.__app = { state, engine, viewer, license, exportModel, exportParts, EXPORT_FORMATS, selectItem, setVisible, openEntry };

// オフラインでも使えるようにする。この PC での開発中は、古いファイルが残らないよう ?sw=1 のときだけ入れる
if ("serviceWorker" in navigator && (!isLocal || new URLSearchParams(location.search).get("sw") === "1")) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}
