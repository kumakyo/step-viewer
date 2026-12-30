// 3D の表示。回転・移動・拡大、表示の切り替え、断面、2 点間の計測、画像の書き出し。
// 座標は CAD の慣例どおり Z が上。長さの単位は mm。
import * as THREE from "three";
import { OrbitControls } from "../vendor/three/OrbitControls.js";

const EDGE_COLOR = 0x1f2933;
// 選んだ部品の色。部品のもとの色と紛れないよう、2 色のうち遠いほうを使う
const SELECT_COLORS = [new THREE.Color(0xff9a1f), new THREE.Color(0x2f8cff)];
const colorDistance = (a, b) => Math.hypot(a.r - b.r, a.g - b.g, a.b - b.b);
const selectColorFor = (base) => (colorDistance(base, SELECT_COLORS[0]) >= colorDistance(base, SELECT_COLORS[1]) ? SELECT_COLORS[0] : SELECT_COLORS[1]);
const MEASURE_COLOR = 0xd6336c;
// 断面の切り口を部品ごとの色で塗るのは、部品がこの数まで。それより多いと描画が重くなるので 1 色で塗る
const CAP_PER_PART_LIMIT = 300;
// 断面の輪郭線は、つまみを動かすたびに全部の三角形を調べて作る。三角形がこの数を超えたら描かない
const SECTION_LINE_LIMIT = 3000000;
const FOV = 32;

// 見る向き。値は「注視点から見たカメラの方向」
const VIEWS = {
  iso: [1, -1, 0.8],
  front: [0, -1, 0],
  back: [0, 1, 0],
  right: [1, 0, 0],
  left: [-1, 0, 0],
  top: [0, -1e-4, 1],
  bottom: [0, 1e-4, -1],
};

function makeLabelSprite(text, color) {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 64;
  const ctx = canvas.getContext("2d");
  ctx.font = "bold 44px Segoe UI, sans-serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillStyle = color;
  ctx.fillText(text, 32, 34);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: texture, depthTest: false }));
  sprite.scale.set(0.42, 0.42, 1);
  return sprite;
}

// 辺 p-q が平面と交わる点を out に足す。dp, dq は平面からの距離 (符号つき)
function cut(position, p, q, dp, dq, out) {
  const f = dp / (dp - dq);
  out.push(position[p] + (position[q] - position[p]) * f, position[p + 1] + (position[q + 1] - position[p + 1]) * f, position[p + 2] + (position[q + 2] - position[p + 2]) * f);
}

export class Viewer3D {
  constructor(canvas, { onSelect = () => {}, onMeasure = () => {}, labelEl = null } = {}) {
    this.canvas = canvas;
    this.onSelect = onSelect;
    this.onMeasure = onMeasure;
    this.labelEl = labelEl;
    this.parts = []; // { group, mesh, edges, baseColor, visible }
    this.selected = new Set();
    this.display = "shaded-edges";
    this.background = new THREE.Color(0xf4f6f8);
    this.section = { enabled: false, axis: "x", position: 0.5, flip: false };
    this.measure = { enabled: false, points: [] };
    this.box = new THREE.Box3();
    this.sphere = new THREE.Sphere(new THREE.Vector3(), 1);

    // stencil: 断面の切り口を塗るのに使う
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: true, stencil: true });
    this.renderer.autoClear = false;
    this.renderer.localClippingEnabled = true;
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));

    this.scene = new THREE.Scene();
    this.persp = new THREE.PerspectiveCamera(FOV, 1, 0.1, 1000);
    this.ortho = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 1000);
    for (const camera of [this.persp, this.ortho]) {
      camera.up.set(0, 0, 1);
      // カメラと一緒に動く明かり。どの向きから見ても形が分かる
      const light = new THREE.DirectionalLight(0xffffff, 2.2);
      light.position.set(-0.4, 0.7, 1);
      camera.add(light);
      camera.add(light.target);
      light.target.position.set(0, 0, -1);
      this.scene.add(camera);
    }
    this.camera = this.persp;
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8f98, 1.6));

    this.model = new THREE.Group();
    this.scene.add(this.model);

    // 断面の切り口を塗るための部品 (断面を使っている間だけ中身がある)
    this.capGroup = new THREE.Group();
    this.scene.add(this.capGroup);
    this.caps = [];
    // 断面の輪郭線 (切る平面と形が交わる線)
    this.sectionLines = new THREE.LineSegments(new THREE.BufferGeometry(), new THREE.LineBasicMaterial({ color: EDGE_COLOR }));
    this.sectionLines.visible = false;
    this.sectionLines.frustumCulled = false;
    this.sectionLines.renderOrder = 1e6; // 切り口を塗ったあとに描く
    this.scene.add(this.sectionLines);

    // 計測の印 (常に手前に描く)
    this.measureGroup = new THREE.Group();
    this.measureGroup.renderOrder = 10;
    this.scene.add(this.measureGroup);

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = false;
    this.controls.zoomToCursor = true;
    this.controls.rotateSpeed = 0.9;
    this.controls.addEventListener("change", () => this.requestRender());

    this.plane = new THREE.Plane(new THREE.Vector3(-1, 0, 0), 0);
    this.raycaster = new THREE.Raycaster();

    this._buildGizmo();
    this._bindPointer();
    this._frame = 0;
    new ResizeObserver(() => this.resize()).observe(canvas.parentElement);
    this.resize();
  }

  // ---- 画面の大きさ、描画 ------------------------------------------------------
  resize() {
    const parent = this.canvas.parentElement;
    const width = Math.max(1, parent.clientWidth);
    const height = Math.max(1, parent.clientHeight);
    this.width = width;
    this.height = height;
    this.renderer.setSize(width, height, false);
    this._updateProjection();
    this.render();
  }

  _updateProjection() {
    const aspect = this.width / this.height;
    this.persp.aspect = aspect;
    this.persp.updateProjectionMatrix();
    const half = this.orthoHalf || 1;
    this.ortho.left = -half * aspect;
    this.ortho.right = half * aspect;
    this.ortho.top = half;
    this.ortho.bottom = -half;
    this.ortho.updateProjectionMatrix();
  }

  requestRender() {
    if (this._frame) return;
    this._frame = requestAnimationFrame(() => {
      this._frame = 0;
      this.render();
    });
  }

  // 手前と奥の限界を、形がちょうど収まるように決める (細かい形でも奥行きの精度が落ちない)
  _updateDepthRange() {
    const camera = this.camera;
    const direction = camera.getWorldDirection(new THREE.Vector3());
    const depth = this.sphere.center.clone().sub(camera.position).dot(direction);
    const r = this.sphere.radius * 1.05;
    if (camera.isPerspectiveCamera) {
      camera.far = Math.max(depth + r, r * 0.01);
      camera.near = Math.max(depth - r, camera.far * 1e-4);
    } else {
      camera.near = depth - r;
      camera.far = depth + r;
    }
    camera.updateProjectionMatrix();
  }

  render() {
    const { renderer } = this;
    this._updateDepthRange();
    renderer.setViewport(0, 0, this.width, this.height);
    renderer.setScissorTest(false);
    renderer.setClearColor(this.background, this._clearAlpha ?? 1);
    renderer.clear();
    renderer.render(this.scene, this.camera);
    if (!this._hideGizmo && this.parts.length) this._renderGizmo();
    this._placeLabel();
  }

  // ---- 向きを示す 3 本の軸 (左下) ------------------------------------------------
  _buildGizmo() {
    this.gizmoScene = new THREE.Scene();
    this.gizmoCamera = new THREE.OrthographicCamera(-1.5, 1.5, 1.5, -1.5, 0.1, 10);
    this.gizmoCamera.up.set(0, 0, 1);
    const axes = [
      ["X", [1, 0, 0], "#d64545"],
      ["Y", [0, 1, 0], "#2f9e44"],
      ["Z", [0, 0, 1], "#2b6cb0"],
    ];
    for (const [label, dir, color] of axes) {
      const geometry = new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3(...dir)]);
      this.gizmoScene.add(new THREE.Line(geometry, new THREE.LineBasicMaterial({ color, depthTest: false })));
      const sprite = makeLabelSprite(label, color);
      sprite.position.set(dir[0] * 1.25, dir[1] * 1.25, dir[2] * 1.25);
      this.gizmoScene.add(sprite);
    }
  }

  _renderGizmo() {
    const { renderer } = this;
    const size = 84;
    const direction = this.camera.getWorldDirection(new THREE.Vector3());
    this.gizmoCamera.position.copy(direction).multiplyScalar(-5);
    this.gizmoCamera.up.copy(this.camera.up);
    this.gizmoCamera.quaternion.copy(this.camera.quaternion);
    this.gizmoCamera.updateMatrixWorld();
    renderer.setViewport(6, 6, size, size);
    renderer.setScissor(6, 6, size, size);
    renderer.setScissorTest(true);
    renderer.clearDepth();
    renderer.render(this.gizmoScene, this.gizmoCamera);
    renderer.setScissorTest(false);
    renderer.setViewport(0, 0, this.width, this.height);
  }

  // ---- モデル ------------------------------------------------------------------
  clear() {
    for (const part of this.parts) {
      part.mesh.geometry.dispose();
      part.mesh.material.dispose();
      part.edges.geometry.dispose();
      part.edges.material.dispose();
    }
    this.model.clear();
    this._clearCaps();
    this.parts = [];
    this.selected.clear();
    this.clearMeasure();
  }

  // meshes: worker.js が返した配列。colors: 部品ごとの色 (colors.js の partColors)。
  // keepView: 同じファイルを細かさだけ変えて読み直したとき、向きと表示・非表示をそのままにする
  setModel(meshes, colors, { keepView = false } = {}) {
    const hidden = keepView && this.parts.length === meshes.length ? this.parts.map((p) => !p.visible) : [];
    this.clear();

    for (const [i, m] of meshes.entries()) {
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.BufferAttribute(m.position, 3));
      geometry.setIndex(new THREE.BufferAttribute(m.index, 1));
      if (m.normal) geometry.setAttribute("normal", new THREE.BufferAttribute(m.normal, 3));
      else geometry.computeVertexNormals();

      const baseColor = new THREE.Color().setRGB(colors[i][0], colors[i][1], colors[i][2]); // 光の強さに比例した値 (リニア) で届く

      let vertexColors = false;
      if (m.faceColors) {
        // 面ごとの色を頂点の色にする。色のない面は部品の色
        const colors = new Float32Array(m.position.length);
        for (let v = 0; v < colors.length; v += 3) {
          colors[v] = baseColor.r;
          colors[v + 1] = baseColor.g;
          colors[v + 2] = baseColor.b;
        }
        for (let f = 0; f < m.faceRanges.length / 2; f++) {
          if (Number.isNaN(m.faceColors[f * 3])) continue;
          for (let t = m.faceRanges[f * 2] * 3; t < (m.faceRanges[f * 2 + 1] + 1) * 3; t++) {
            colors.set(m.faceColors.subarray(f * 3, f * 3 + 3), m.index[t] * 3);
          }
        }
        geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
        vertexColors = true;
      }

      const material = new THREE.MeshStandardMaterial({
        color: vertexColors ? 0xffffff : baseColor,
        vertexColors,
        roughness: 0.62,
        metalness: 0.08,
        side: THREE.DoubleSide,
        polygonOffset: true, // 輪郭線が面に埋もれないよう、面をわずかに奥へ
        polygonOffsetFactor: 1,
        polygonOffsetUnits: 1,
      });
      const mesh = new THREE.Mesh(geometry, material);
      mesh.userData.part = i;

      const edgeGeometry = new THREE.BufferGeometry();
      edgeGeometry.setAttribute("position", new THREE.BufferAttribute(m.edges, 3));
      const edges = new THREE.LineSegments(edgeGeometry, new THREE.LineBasicMaterial({ color: EDGE_COLOR }));

      const group = new THREE.Group();
      group.add(mesh, edges);
      group.visible = !hidden[i];
      this.model.add(group);
      this.parts.push({ group, mesh, edges, baseColor, vertexColors, visible: !hidden[i], min: m.min, max: m.max, closed: m.closed });
    }

    this.box.makeEmpty();
    for (const part of this.parts) {
      this.box.expandByPoint(new THREE.Vector3(...part.min));
      this.box.expandByPoint(new THREE.Vector3(...part.max));
    }
    this.box.getBoundingSphere(this.sphere);
    if (!(this.sphere.radius > 0)) this.sphere.radius = 1;
    this._clipped = false;
    this._applyDisplay();
    this._applySection();
    if (!keepView) this.setView("iso");
    else this.render();
  }

  // ---- 見る向き、拡大 ------------------------------------------------------------
  _boundsOf(indices) {
    const box = new THREE.Box3();
    const list = indices ? [...indices] : this.parts.map((_, i) => i).filter((i) => this.parts[i].visible);
    for (const i of list) {
      box.expandByPoint(new THREE.Vector3(...this.parts[i].min));
      box.expandByPoint(new THREE.Vector3(...this.parts[i].max));
    }
    if (box.isEmpty()) box.copy(this.box);
    return box.getBoundingSphere(new THREE.Sphere());
  }

  // 形が画面に収まるように、向きはそのままでカメラを置き直す
  fit(indices = null, direction = null) {
    if (!this.parts.length) return;
    const sphere = this._boundsOf(indices);
    const r = Math.max(sphere.radius, 1e-6);
    const dir = direction || this.camera.position.clone().sub(this.controls.target);
    if (dir.lengthSq() === 0) dir.set(1, -1, 0.8);
    dir.normalize();
    const aspect = this.width / this.height;
    // 縦と横の狭いほうに合わせる
    const halfV = THREE.MathUtils.degToRad(FOV / 2);
    const halfH = Math.atan(Math.tan(halfV) * aspect);
    const distance = (r * 1.08) / Math.sin(Math.min(halfV, halfH));
    this.controls.target.copy(sphere.center);
    for (const camera of [this.persp, this.ortho]) {
      camera.position.copy(sphere.center).addScaledVector(dir, distance);
      camera.zoom = 1;
    }
    this.orthoHalf = (r * 1.08) / Math.min(1, aspect);
    this._updateProjection();
    this.controls.update();
    this.render();
  }

  setView(name) {
    const v = VIEWS[name] || VIEWS.iso;
    this.fit(null, new THREE.Vector3(...v));
  }

  setProjection(kind) {
    const next = kind === "orthographic" ? this.ortho : this.persp;
    if (next === this.camera) return;
    const target = this.controls.target;
    const offset = this.camera.position.clone().sub(target);
    const distance = offset.length();
    const tan = Math.tan(THREE.MathUtils.degToRad(FOV / 2));
    if (next === this.ortho) {
      // いま見えている範囲と同じ大きさになるようにする
      this.orthoHalf = distance * tan;
      this.ortho.zoom = 1;
      this.ortho.position.copy(this.camera.position);
    } else {
      const half = (this.orthoHalf || 1) / this.ortho.zoom;
      this.persp.position.copy(target).addScaledVector(offset.normalize(), half / tan);
    }
    next.quaternion.copy(this.camera.quaternion);
    this.camera = next;
    this.controls.object = next;
    this._updateProjection();
    this.controls.update();
    this.render();
  }

  zoomBy(factor) {
    if (this.camera.isPerspectiveCamera) {
      const offset = this.camera.position.clone().sub(this.controls.target).multiplyScalar(1 / factor);
      this.camera.position.copy(this.controls.target).add(offset);
    } else {
      this.camera.zoom *= factor;
      this.camera.updateProjectionMatrix();
    }
    this.controls.update();
    this.render();
  }

  // ---- 表示の切り替え ------------------------------------------------------------
  setDisplay(mode) {
    this.display = mode;
    this._applyDisplay();
    this._updateSectionLines();
    this.render();
  }

  _applyDisplay() {
    const mode = this.display;
    for (const [i, part] of this.parts.entries()) {
      const material = part.mesh.material;
      const selected = this.selected.has(i);
      const SELECT_COLOR = selectColorFor(part.baseColor);
      part.mesh.visible = mode !== "wireframe";
      part.edges.visible = mode !== "shaded";
      const xray = mode === "xray";
      material.transparent = xray;
      material.opacity = xray ? 0.28 : 1;
      material.depthWrite = !xray;
      // 陰線消去: 面を背景の色で塗りつぶし、線だけが見えるようにする
      const hiddenLine = mode === "hidden-line";
      material.emissive.copy(hiddenLine ? this.background : selected ? SELECT_COLOR : new THREE.Color(0));
      material.emissiveIntensity = hiddenLine ? 1 : selected ? 0.12 : 0;
      material.color.copy(hiddenLine ? new THREE.Color(0) : selected ? SELECT_COLOR : part.vertexColors ? new THREE.Color(0xffffff) : part.baseColor);
      material.vertexColors = part.vertexColors && !hiddenLine && !selected;
      material.needsUpdate = true;
      part.edges.material.color.set(selected && mode !== "shaded-edges" ? SELECT_COLOR : EDGE_COLOR);
    }
    this._applyCapStyle();
  }

  setBackground(hex) {
    this.background.set(hex);
    this._applyDisplay();
    this.render();
  }

  setVisible(indices, visible) {
    for (const i of indices) {
      const part = this.parts[i];
      if (!part) continue;
      part.visible = visible;
      part.group.visible = visible;
      for (const object of part.capObjects || []) object.visible = visible;
    }
    if (this.section.enabled) this._updateSectionLines();
    this.render();
  }

  select(indices) {
    this.selected = new Set(indices || []);
    this._applyDisplay();
    this.render();
  }

  // ---- 断面 --------------------------------------------------------------------
  setSection(options) {
    Object.assign(this.section, options);
    this._applySection();
    this.render();
  }

  _applySection() {
    const { axis, position, flip } = this.section;
    const k = { x: 0, y: 1, z: 2 }[axis];
    const min = this.box.min.getComponent(k);
    const max = this.box.max.getComponent(k);
    const at = min + (max - min) * position;
    // 残す側。最初の向き (右・手前・上から見る) で切り口がこちらを向くように、軸ごとに決める
    const sign = (axis === "y" ? 1 : -1) * (flip ? -1 : 1);
    const normal = new THREE.Vector3();
    normal.setComponent(k, sign);
    // 平面の式は normal・p + constant >= 0 の側が残る
    this.plane.normal.copy(normal);
    this.plane.constant = -sign * at;
    this.sectionAt = at;

    // 切る・切らないが変わったときだけ、部品の描き方を作り直す (つまみを動かすたびにやると重い)
    const enabled = this.section.enabled;
    if (enabled !== this._clipped) {
      this._clipped = enabled;
      const planes = enabled ? [this.plane] : null;
      for (const part of this.parts) {
        for (const material of [part.mesh.material, part.edges.material]) {
          material.clippingPlanes = planes;
          material.needsUpdate = true;
        }
      }
      if (enabled) this._buildCaps();
      else this._clearCaps();
    }
    if (enabled) {
      // 切り口を塗る板を、切る平面の上に置く
      const center = this.plane.projectPoint(this.sphere.center, new THREE.Vector3());
      const size = this.sphere.radius * 2.2;
      for (const cap of this.caps) {
        cap.position.copy(center);
        cap.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), normal.clone().negate());
        cap.scale.set(size, size, 1);
      }
    }
    this._updateSectionLines();
  }

  // 切る平面と三角形が交わる線分を集めて、輪郭線にする
  _updateSectionLines() {
    const lines = this.sectionLines;
    const total = this.parts.reduce((n, part) => n + (part.visible ? part.mesh.geometry.index.count / 3 : 0), 0);
    lines.visible = this.section.enabled && this.display !== "shaded" && total <= SECTION_LINE_LIMIT;
    if (!lines.visible) return;
    const k = { x: 0, y: 1, z: 2 }[this.section.axis];
    const at = this.sectionAt;
    const out = [];
    for (const part of this.parts) {
      if (!part.visible) continue;
      if (part.min[k] > at || part.max[k] < at) continue; // この部品は平面に届いていない
      const position = part.mesh.geometry.getAttribute("position").array;
      const index = part.mesh.geometry.index.array;
      for (let t = 0; t < index.length; t += 3) {
        const a = index[t] * 3, b = index[t + 1] * 3, c = index[t + 2] * 3;
        const da = position[a + k] - at, db = position[b + k] - at, dc = position[c + k] - at;
        const sa = da >= 0, sb = db >= 0, sc = dc >= 0;
        if (sa === sb && sb === sc) continue;
        // 3 つの辺のうち、両端が平面の反対側にある 2 つの辺が平面と交わる
        if (sa !== sb) cut(position, a, b, da, db, out);
        if (sb !== sc) cut(position, b, c, db, dc, out);
        if (sc !== sa) cut(position, c, a, dc, da, out);
      }
    }
    lines.geometry.dispose();
    lines.geometry = new THREE.BufferGeometry();
    lines.geometry.setAttribute("position", new THREE.BufferAttribute(new Float32Array(out), 3));
  }

  // 切り口を塗る仕組み。閉じた立体を平面で切ると、平面の上の点のうち立体の内側にあるものは、
  // そこから見て「裏向きの面」のほうが「表向きの面」より多く重なって見える。その差をステンシルに数え、
  // 差が 0 でない所だけ板を描く。面だけの形 (閉じていない形) は内側が決まらないので塗らない
  _buildCaps() {
    this._clearCaps();
    const closed = this.parts.map((part, i) => i).filter((i) => this.parts[i].closed);
    if (!closed.length) return;
    const perPart = closed.length <= CAP_PER_PART_LIMIT;
    const stencil = (side, op) =>
      new THREE.MeshBasicMaterial({
        side,
        colorWrite: false,
        depthWrite: false,
        depthTest: false,
        clippingPlanes: [this.plane],
        stencilWrite: true,
        stencilFunc: THREE.AlwaysStencilFunc,
        stencilFail: op,
        stencilZFail: op,
        stencilZPass: op,
      });
    this.capMaterials = [stencil(THREE.BackSide, THREE.IncrementWrapStencilOp), stencil(THREE.FrontSide, THREE.DecrementWrapStencilOp)];
    this.capGeometry = new THREE.PlaneGeometry(1, 1);
    const addCap = (order) => {
      const material = new THREE.MeshStandardMaterial({
        roughness: 0.8,
        metalness: 0,
        side: THREE.DoubleSide,
        polygonOffset: true, // 輪郭線が埋もれないよう、わずかに奥へ
        polygonOffsetFactor: 1,
        polygonOffsetUnits: 1,
        stencilWrite: true,
        stencilRef: 0,
        stencilFunc: THREE.NotEqualStencilFunc,
        stencilFail: THREE.ReplaceStencilOp,
        stencilZFail: THREE.ReplaceStencilOp,
        stencilZPass: THREE.ReplaceStencilOp,
      });
      const cap = new THREE.Mesh(this.capGeometry, material);
      cap.renderOrder = order + 0.5;
      // 次の部品のために、数えた値を消しておく
      cap.onAfterRender = (renderer) => renderer.clearStencil();
      this.capGroup.add(cap);
      this.caps.push(cap);
      return cap;
    };
    let shared = null;
    for (const [n, i] of closed.entries()) {
      const part = this.parts[i];
      const order = perPart ? n + 1 : 1;
      part.capObjects = this.capMaterials.map((material) => {
        const mesh = new THREE.Mesh(part.mesh.geometry, material);
        mesh.renderOrder = order;
        mesh.visible = part.visible;
        this.capGroup.add(mesh);
        return mesh;
      });
      if (perPart) {
        const cap = addCap(order);
        cap.userData.part = i;
        cap.visible = part.visible;
        part.capObjects.push(cap);
      } else {
        shared ??= addCap(order);
      }
    }
    this._applyCapStyle();
  }

  _clearCaps() {
    for (const part of this.parts) part.capObjects = null;
    for (const cap of this.caps) cap.material.dispose();
    for (const material of this.capMaterials || []) material.dispose();
    this.capGeometry?.dispose();
    this.capGroup.clear();
    this.caps = [];
    this.capMaterials = null;
    this.capGeometry = null;
  }

  // 切り口の色。部品の色を少し暗くしたもの。線だけの表示と透かした表示では塗らない
  _applyCapStyle() {
    const mode = this.display;
    this.capGroup.visible = mode !== "wireframe" && mode !== "xray";
    for (const cap of this.caps) {
      const part = this.parts[cap.userData.part];
      const material = cap.material;
      if (mode === "hidden-line") {
        material.color.set(0);
        material.emissive.copy(this.background).multiplyScalar(0.86);
      } else {
        material.color.copy(part ? part.baseColor : new THREE.Color(0x9aa5b1)).multiplyScalar(0.72);
        material.emissive.set(0);
      }
    }
  }

  // ---- クリック: 部品の選択、計測 ------------------------------------------------
  _bindPointer() {
    let down = null;
    this.canvas.addEventListener("pointerdown", (e) => {
      down = { x: e.clientX, y: e.clientY, button: e.button };
      this.canvas.classList.add("dragging");
    });
    window.addEventListener("pointerup", (e) => {
      this.canvas.classList.remove("dragging");
      if (!down || e.target !== this.canvas) {
        down = null;
        return;
      }
      const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y);
      const button = down.button;
      down = null;
      if (moved > 4 || button !== 0) return; // 動かした場合は回転などの操作
      this._click(e);
    });
  }

  _hit(event) {
    const rect = this.canvas.getBoundingClientRect();
    const ndc = new THREE.Vector2(((event.clientX - rect.left) / rect.width) * 2 - 1, -((event.clientY - rect.top) / rect.height) * 2 + 1);
    this.camera.updateMatrixWorld();
    this.raycaster.setFromCamera(ndc, this.camera);
    const meshes = this.parts.filter((p) => p.visible).map((p) => p.mesh);
    const hits = this.raycaster.intersectObjects(meshes, false);
    // 断面で切り取られた側は当たらなかったことにする
    const hit = hits.find((h) => !this.section.enabled || this.plane.distanceToPoint(h.point) >= 0);
    if (!hit) return null;

    // 三角形の頂点が近ければ、そこに吸い付ける (角や縁を正確に測れる)
    const position = hit.object.geometry.getAttribute("position");
    let best = hit.point;
    let bestPx = 12;
    for (const vi of [hit.face.a, hit.face.b, hit.face.c]) {
      const v = new THREE.Vector3().fromBufferAttribute(position, vi);
      const screen = v.clone().project(this.camera);
      const px = Math.hypot(((screen.x - ndc.x) * rect.width) / 2, ((screen.y - ndc.y) * rect.height) / 2);
      if (px < bestPx) {
        bestPx = px;
        best = v;
      }
    }
    return { part: hit.object.userData.part, point: hit.point, snapped: best };
  }

  _click(event) {
    const hit = this._hit(event);
    if (this.measure.enabled) {
      if (!hit) return;
      if (this.measure.points.length >= 2) this.measure.points = [];
      this.measure.points.push(hit.snapped.clone());
      this._drawMeasure();
      return;
    }
    this.onSelect(hit ? hit.part : null, event);
  }

  setMeasure(enabled) {
    this.measure.enabled = enabled;
    this.canvas.classList.toggle("measuring", enabled);
    if (!enabled) this.clearMeasure();
  }

  clearMeasure() {
    this.measure.points = [];
    this._drawMeasure();
  }

  _drawMeasure() {
    for (const child of [...this.measureGroup.children]) {
      child.geometry.dispose();
      child.material.dispose();
    }
    this.measureGroup.clear();
    const points = this.measure.points;
    if (points.length) {
      const geometry = new THREE.BufferGeometry().setFromPoints(points);
      const dots = new THREE.Points(geometry, new THREE.PointsMaterial({ color: MEASURE_COLOR, size: 9, sizeAttenuation: false, depthTest: false }));
      dots.renderOrder = 11;
      this.measureGroup.add(dots);
      if (points.length === 2) {
        const line = new THREE.Line(geometry.clone(), new THREE.LineBasicMaterial({ color: MEASURE_COLOR, depthTest: false }));
        line.renderOrder = 10;
        this.measureGroup.add(line);
      }
    }
    const [a, b] = points;
    this.onMeasure(points.length === 2 ? { distance: a.distanceTo(b), dx: Math.abs(b.x - a.x), dy: Math.abs(b.y - a.y), dz: Math.abs(b.z - a.z) } : null, points.length);
    this.render();
  }

  // 計測の結果の札を、線の中点に置く
  _placeLabel() {
    if (!this.labelEl) return;
    const points = this.measure.points;
    if (points.length !== 2) {
      this.labelEl.hidden = true;
      return;
    }
    const mid = points[0].clone().add(points[1]).multiplyScalar(0.5).project(this.camera);
    this.labelEl.hidden = false;
    this.labelEl.style.left = `${((mid.x + 1) / 2) * this.width}px`;
    this.labelEl.style.top = `${((1 - mid.y) / 2) * this.height}px`;
  }

  // ---- 画像 --------------------------------------------------------------------
  // いま見えているとおりの画像を PNG で返す。scale: 画面の何倍の大きさにするか
  snapshot({ scale = 2, transparent = false } = {}) {
    const { renderer } = this;
    const ratio = renderer.getPixelRatio();
    const max = renderer.capabilities.maxTextureSize || 4096;
    const k = Math.min(scale, max / this.width, max / this.height);
    renderer.setPixelRatio(k);
    renderer.setSize(this.width, this.height, false);
    this._hideGizmo = true;
    this._clearAlpha = transparent ? 0 : 1;
    this.render();
    const url = this.canvas.toDataURL("image/png");
    this._hideGizmo = false;
    this._clearAlpha = 1;
    renderer.setPixelRatio(ratio);
    renderer.setSize(this.width, this.height, false);
    this.render();
    return fetch(url).then((r) => r.blob());
  }
}
