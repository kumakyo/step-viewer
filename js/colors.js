// 部品の色を決める。画面の表示と書き出しの両方で同じ色を使う。
// 色は [r, g, b]、0-1、光の強さに比例した値 (リニア)。CAD ファイルから読んだ色もこの形で届く。

const toLinear = (v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const toSrgb = (v) => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055);
const fromHex = (hex) => [(hex >> 16) & 255, (hex >> 8) & 255, hex & 255].map((c) => toLinear(c / 255));

export const DEFAULT_COLOR = fromHex(0xaab4c0);
// 色の指定がないファイルで、部品を見分けやすくするための色
const PALETTE = [0x9fb3c8, 0xd9a86c, 0x8fbf9f, 0xc9a0c4, 0xd6cf8a, 0x8fc1d4, 0xd99a8f, 0xb0b7a3].map(fromHex);

function hashName(name) {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return h;
}

// meshes: worker.js が返した配列。
// 戻り値: { colors: 部品ごとの色, auto: ファイルに色がなく、こちらで色分けしたか }
export function partColors(meshes) {
  const anyColor = meshes.some((m) => m.color || m.faceColors);
  const auto = !anyColor && meshes.length > 1;
  const colors = meshes.map((m, i) => {
    if (m.color) return m.color;
    // 同じ名前の部品 (同じボルトなど) は同じ色にする
    if (auto) return PALETTE[hashName(m.name || String(i)) % PALETTE.length];
    return DEFAULT_COLOR;
  });
  return { colors, auto };
}

export function cssColor([r, g, b]) {
  const byte = (v) => Math.max(0, Math.min(255, Math.round(toSrgb(v) * 255)));
  return `rgb(${byte(r)}, ${byte(g)}, ${byte(b)})`;
}
