// 3D 生成：Microsoft 的 TRELLIS.2（開源、MIT），透過 Hugging Face 上的官方示範服務呼叫
// 用的是使用者自己 Hugging Face 帳號的 ZeroGPU 額度，需要密鑰 HF_TOKEN
// 流程：上傳照片 → 讓它自己去背 → 生成 GLB → 下載
// 2026-12-28 實測：單張去背照片約一分鐘出模型；沒去背的白底圖會多生一片地板，所以去背這一步不能省

const HOST = "https://microsoft-trellis-2.hf.space";
const BASE = `${HOST}/gradio_api`;
// 這個服務開了好幾台副本，檔案只存在生成它的那一台。請求落到別台會回 403「File not allowed」
// （2026-12-30 遇到：模型做出來了卻抓不回來）。所以上傳時記下是哪一台，之後每個請求都指定那一台
// 指定的寫法是 /--replicas/<代號後半段>/（回應標頭給的是 u7a7mjzw-mg4vk，要用的是 mg4vk）。2026-12-30 三台各試 6 次都固定
const pin = (replica) => { const id = (replica || "").split("-").pop(); return id ? `${HOST}/--replicas/${id}/gradio_api` : BASE; };
const NAMES = { start: "start_session", preprocess: "preprocess_image", generate: "generate_glb" };
const FALLBACK = { start: 2, preprocess: 4, generate: 6 }; // 2026-12-29 對過的編號，查不到時才用

// 每個步驟的編號要向服務查：它改版時編號會變，名稱比較不會
export async function steps(token) {
  try {
    const r = await fetch(`${HOST}/config`, { headers: auth(token) });
    if (!r.ok) return FALLBACK;
    const deps = (await r.json()).dependencies || [];
    const out = {};
    for (const [k, name] of Object.entries(NAMES)) {
      const d = deps.find((x) => x.api_name === name);
      if (!d) throw new Error(`TRELLIS.2 的服務改版了，找不到 ${name} 這個步驟`);
      out[k] = d.id;
    }
    // 生成那一步的參數個數變了，照舊送會做出錯的東西，寧可停下來
    const g = deps.find((x) => x.api_name === NAMES.generate);
    if (g.inputs?.length !== 17) throw new Error("TRELLIS.2 的服務改版了，生成步驟的參數和原本不一樣");
    return out;
  } catch (e) {
    if (/改版/.test(e?.message || "")) throw e;
    return FALLBACK;
  }
}

const auth = (token) => ({ authorization: `Bearer ${token}` });

async function upload(token, bytes, type) {
  const form = new FormData();
  form.append("files", new Blob([bytes], { type }), type === "image/png" ? "photo.png" : "photo.jpg");
  const r = await fetch(`${BASE}/upload`, { method: "POST", headers: auth(token), body: form });
  if (!r.ok) throw new Error(`上傳照片失敗（${r.status}）`);
  const [path] = await r.json();
  return { replica: r.headers.get("x-proxied-replica") || "", file: { path, orig_name: "photo", mime_type: type, meta: { _type: "gradio.FileData" } } };
}

// 送出一個步驟，讀事件串流直到它完成
async function run(token, base, session, fnIndex, data, onProgress) {
  const j = await fetch(`${base}/queue/join`, {
    method: "POST",
    headers: { ...auth(token), "content-type": "application/json" },
    body: JSON.stringify({ data, event_data: null, fn_index: fnIndex, trigger_id: null, session_hash: session }),
  });
  if (!j.ok) throw new Error(`排隊失敗（${j.status}）：${(await j.text()).slice(0, 200)}`);
  const { event_id } = await j.json();
  const s = await fetch(`${base}/queue/data?session_hash=${session}`, { headers: { ...auth(token), accept: "text/event-stream" } });
  if (!s.ok || !s.body) throw new Error(`讀不到進度（${s.status}）`);
  const reader = s.body.getReader(), dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let cut;
    while ((cut = buf.indexOf("\n\n")) >= 0) {
      const line = buf.slice(0, cut).split("\n").find((l) => l.startsWith("data:"));
      buf = buf.slice(cut + 2);
      if (!line) continue;
      let m; try { m = JSON.parse(line.slice(5)); } catch { continue; }
      if (m.event_id && m.event_id !== event_id) continue;
      if (m.msg === "progress" && onProgress) onProgress(m);
      if (m.msg === "process_completed") {
        reader.cancel().catch(() => {});
        if (!m.success) {
          const why = m.output?.error || m.title || "生成失敗";
          const e = new Error(/quota|limit/i.test(String(why)) ? quotaText(String(why)) : String(why).slice(0, 200));
          e.code = /quota|limit/i.test(String(why)) ? "no_quota" : "engine";
          e.raw = String(why).slice(0, 300);
          throw e;
        }
        return m.output.data;
      }
      if (m.msg === "unexpected_error") throw new Error(String(m.message || "服務端發生錯誤").slice(0, 200));
    }
  }
  throw new Error("連線中斷，沒有收到結果");
}

// 額度不夠時服務會說還要等多久（Try again in 時:分:秒），換成看得懂的話
export function quotaText(why) {
  const m = /Try again in (\d+):(\d+):(\d+)/.exec(why);
  if (!m) return "Hugging Face 的 GPU 額度用完了，過一陣子再試";
  const min = +m[1] * 60 + +m[2] + 1;
  const wait = min >= 90 ? `大約 ${Math.round(min / 60)} 小時後` : `大約 ${min} 分鐘後`;
  return `Hugging Face 今天的 GPU 額度不夠做模型了，${wait}可以再做`;
}

export const hfReady = (env) => !!env.HF_TOKEN;

// 回傳 GLB 的位元組
export async function generate(token, bytes, type, { faces = 120000, texture = 2048, onProgress, onStep } = {}) {
  const session = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  const FN = await steps(token);
  const { replica, file: photo } = await upload(token, bytes, type);
  const base = pin(replica);
  // 還沒用到 GPU 之前先確認：指定那一台之後，剛上傳的照片讀得回來。讀不回來代表之後模型也會抓不到，先停
  const back = await fetch(`${base}/file=${photo.path}`, { headers: auth(token) });
  if (!back.ok) throw new Error(`連不到同一台建模主機（${back.status}），還沒開始做模型，沒有用到額度`);
  await back.arrayBuffer();
  onStep?.("uploaded");
  await run(token, base, session, FN.start, []);
  const [cut] = await run(token, base, session, FN.preprocess, [photo]);            // 去背（已經是透明背景的圖會直接沿用）
  onStep?.("preprocessed", cut);
  const [glb] = await run(token, base, session, FN.generate, [
    cut, 0, "1024",
    7.5, 0.7, 12, 5.0,      // 結構
    7.5, 0.5, 12, 3.0,      // 形狀
    1.0, 0.0, 12, 3.0,      // 材質
    faces, texture,
  ], onProgress);
  const path = glb?.path || glb?.value?.path;
  if (!path) throw new Error("沒有拿到模型檔");
  // 模型已經做好、額度已經用掉，抓檔這一步多試幾次：先找指定的那一台，再不行才讓它自己分配
  let last = "";
  for (let i = 0; i < 4; i++) {
    for (const url of [`${base}/file=${path}`, `${BASE}/file=${path}`]) {
      const r = await fetch(url, { headers: auth(token) });
      if (r.ok) return r.arrayBuffer();
      last = `${r.status}，主機 ${r.headers.get("x-proxied-replica") || "?"}，原本 ${replica || "?"}：${(await r.text()).slice(0, 80)}`;
    }
    await new Promise((ok) => setTimeout(ok, 1500));
  }
  throw new Error(`下載模型失敗（${last}）`);
}
