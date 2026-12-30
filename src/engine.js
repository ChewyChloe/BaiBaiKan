// 3D 生成：目前接 Tripo 的開發者介面（需要有餘額的金鑰，存成 Worker 的密鑰 TRIPO_API_KEY）
// 設定原則是忠實：不開自動修圖、不開自動補光，材質以原圖顏色為準
import { UA } from "./util.js";

const API = "https://openapi.tripo3d.ai/v3";

// 有 Hugging Face 權杖就用免費的 TRELLIS.2，否則才用要付費的 Tripo
export const engineOf = (env) => (env.HF_TOKEN ? "trellis" : env.TRIPO_API_KEY ? "tripo" : null);

export class EngineError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

async function call(env, path, init = {}) {
  const r = await fetch(API + path, { ...init, headers: { authorization: `Bearer ${env.TRIPO_API_KEY}`, ...(init.headers || {}) } });
  let body = null;
  try { body = await r.json(); } catch { /* 非 JSON */ }
  if (!r.ok || (body && body.code)) {
    const code = body?.code ?? r.status;
    if (code === 2010) throw new EngineError("no_balance", "Tripo 帳戶餘額不足");
    if (r.status === 401) throw new EngineError("bad_key", "Tripo 金鑰無效");
    throw new EngineError("engine", `Tripo 回覆錯誤（${code}）：${body?.message || r.statusText}`);
  }
  return body?.data ?? body;
}

export async function balance(env) {
  const d = await call(env, "/account/balance");
  return { usd: Number(d.balance_amount ?? (d.balance ?? 0) * 0.01) };
}

async function imageBytes(env, image) {
  if (image.key) {
    const obj = await env.BUCKET.get(image.key);
    if (!obj) throw new EngineError("engine", "找不到要用的照片");
    return { buf: await obj.arrayBuffer(), type: obj.httpMetadata?.contentType || "image/jpeg" };
  }
  const r = await fetch(image.url, { headers: { "user-agent": UA } });
  if (!r.ok) throw new EngineError("engine", "讀不到要用的照片");
  return { buf: await r.arrayBuffer(), type: (r.headers.get("content-type") || "image/jpeg").split(";")[0] };
}

export async function submit(env, image) {
  const { buf, type } = await imageBytes(env, image);
  const form = new FormData();
  form.append("file", new Blob([buf], { type }), type === "image/png" ? "photo.png" : "photo.jpg");
  const up = await call(env, "/files", { method: "POST", body: form });
  const task = await call(env, "/generation/image-to-model", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      input: up.file_token,
      model: "v3.5-20261108",
      texture: true,
      pbr: true,
      texture_quality: "detailed",          // 木紋、布紋這類細節需要較高的材質解析度
      texture_alignment: "original_image",  // 顏色以原圖為準
      enable_image_autofix: false,          // 不讓它自動「改善」照片
      auto_size: false,                     // 尺寸由商品規格決定，不用它猜的
      face_limit: 100000,                   // 手機 AR 跑得動的面數
    }),
  });
  return { taskId: task.task_id };
}

export async function poll(env, taskId) {
  const d = await call(env, `/tasks/${taskId}`);
  return {
    status: d.status,
    progress: d.progress ?? null,
    glbUrl: d.output?.model_url || null,
    cost: d.cost_amount ? Number(d.cost_amount) : null,
    error: d.error_message || null,
  };
}
