// ワーカー (worker.js) への呼び出しを Promise で包む。

export class EngineError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.code = code;
    this.detail = detail;
  }
}

let worker = null;
const pending = new Map();
let nextId = 1;

function start() {
  worker = new Worker(new URL("../worker.js", import.meta.url));
  worker.onmessage = ({ data }) => {
    const entry = pending.get(data.id);
    if (!entry) return;
    pending.delete(data.id);
    if (data.ok) entry.resolve(data.result);
    else entry.reject(new EngineError(data.code, data.detail));
  };
  worker.onerror = (e) => {
    // ワーカー自体が止まった場合 (メモリ不足など)。待っている呼び出しを全部失敗にして、次の呼び出しで作り直す
    e.preventDefault?.();
    for (const entry of pending.values()) entry.reject(new EngineError("engine_failed", e.message));
    pending.clear();
    worker.terminate();
    worker = null;
  };
}

function send(type, payload, transfer = []) {
  if (!worker) start();
  return new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    worker.postMessage({ id, type, payload }, transfer);
  });
}

export const engine = {
  // 読み込みの仕組みを先に起動しておく (最初のファイルを開くのが速くなる)
  warm: () => send("warm"),
  // bytes は ArrayBuffer。ワーカーへ渡したあとは、呼び出し側では使えなくなる
  read: (name, bytes, quality = "standard") => send("read", { name, bytes, quality }, [bytes]),
};
