// 比對：把做出來的模型畫面和真實照片一起交給 Claude，挑出比較像的那一個，並列出哪裡不像
// 需要 Worker 密鑰 ANTHROPIC_API_KEY。原則跟其他地方一樣：只寫看得到的差異，不替模型說好話
import Anthropic from "@anthropic-ai/sdk";
import { betaJSONSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/beta/json-schema";
import { UA, toBase64 } from "./util.js";

const MODEL = "claude-opus-5-6";
export const checkReady = (env) => !!env.ANTHROPIC_API_KEY;

const SCHEMA = {
  type: "object",
  properties: {
    best: { type: "integer" },
    candidates: {
      type: "array",
      items: {
        type: "object",
        properties: {
          index: { type: "integer" },
          verdict: { type: "string", enum: ["close", "partly", "broken"] },
          summary: { type: "string" },
          differences: {
            type: "array",
            items: {
              type: "object",
              properties: {
                part: { type: "string" },
                in_model: { type: "string" },
                in_photo: { type: "string" },
                severity: { type: "string", enum: ["major", "minor"] },
                photo: { type: "string" },
              },
              required: ["part", "in_model", "in_photo", "severity", "photo"],
              additionalProperties: false,
            },
          },
        },
        required: ["index", "verdict", "summary", "differences"],
        additionalProperties: false,
      },
    },
    unseen: { type: "array", items: { type: "string" } },
  },
  required: ["best", "candidates", "unseen"],
  additionalProperties: false,
};

async function photo(env, im) {
  let buf, type = "image/jpeg";
  if (im.key) {
    const o = await env.BUCKET.get(im.key);
    if (!o) return null;
    buf = await o.arrayBuffer(); type = o.httpMetadata?.contentType || type;
  } else {
    const r = await fetch(im.small || im.url, { headers: { "user-agent": UA } });
    if (!r.ok) return null;
    type = (r.headers.get("content-type") || type).split(";")[0];
    buf = await r.arrayBuffer();
  }
  if (!/^image\/(jpeg|png|webp)$/.test(type) || buf.byteLength > 3_000_000) return null;
  return { type: "image", source: { type: "base64", media_type: type, data: toBase64(buf) } };
}

// shots：[{ c: 第幾個模型, n: 第幾個角度, type, data(base64) }]
export async function compare(env, job, shots) {
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const cands = job.model.candidates;
  const images = job.product.images, looks = job.looks || {};
  const label = { official: "賣場圖", detail: "賣場說明圖", buyer: "買家實拍", upload: "自己上傳" };

  // 真實照片：先放各個模型用的那張，再補買家實拍與拍到其他部位的圖，最多七張
  const used = new Set(cands.map((c) => c.image));
  const rest = images.filter((i) => !used.has(i.id) && looks[i.id] && !["text_banner", "other"].includes(looks[i.id].kind));
  const order = [...images.filter((i) => used.has(i.id)), ...rest.filter((i) => i.src === "buyer"), ...rest.filter((i) => i.src !== "buyer")].slice(0, 7);

  const content = [{ type: "text", text: `商品：${job.facts?.short_name || job.product.title}\n\n以下先是這件商品的真實照片，每張前面有編號。` }];
  const shown = [];
  for (const im of order) {
    const block = await photo(env, im);
    if (!block) continue;
    const a = looks[im.id];
    content.push({ type: "text", text: `真實照片 ${im.id}（${label[im.src] || "照片"}${a?.product_count > 1 ? "，圖裡不只一件" : ""}）` }, block);
    shown.push(im.id);
  }
  if (!shown.length) throw new Error("讀不到可以對照的真實照片");

  content.push({ type: "text", text: "接著是用照片做出來的 3D 模型，從三個方向各截一張。" });
  cands.forEach((c, i) => {
    const mine = shots.filter((s) => s.c === i).sort((x, y) => x.n - y.n);
    content.push({ type: "text", text: `模型 ${i}（用真實照片 ${c.image}${c.cropped ? " 裁出其中一件" : ""}做成）` });
    for (const s of mine) content.push({ type: "image", source: { type: "base64", media_type: s.type, data: s.data } });
  });

  content.push({ type: "text", text: `請把每個模型跟真實照片比對，照實寫，不要替模型說好話。

verdict：
- close：結構、比例、顏色都對得上，只有小地方不同
- partly：整體認得出是這件商品，但有看得出來的錯誤
- broken：結構壞了，例如零件斷開、飄在空中、多長或少長了一塊、明顯不是照片裡的東西

differences 只列看得到的差異，每一項：part 是部位（例如「底座」「桌面下方」），in_model 寫模型裡的樣子，in_photo 寫照片裡的樣子，photo 填能看到那個部位的真實照片編號，severity 用 major（結構或比例錯）或 minor（顏色、紋路、小零件）。每句二十五個字以內，用平實的詞，不用形容詞。沒有差異就給空陣列。
summary 用一句三十字以內的話說這個模型的狀況。
best 填比較接近真實照片的那個模型編號；只有一個模型就填 0。
unseen 列出所有真實照片都沒拍到、所以模型只能用猜的部位（例如「整個背面」「底部」），最多四項，每項八個字以內。

真實照片裡如果有多件、有雜物、有疊字，那些不算商品本身；模型把雜物做進去要算差異。可調整的部位停在不同高度或角度不算差異。` });

  const res = await client.beta.messages.parse({
    model: MODEL,
    max_tokens: 8000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "medium", format: betaJSONSchemaOutputFormat(SCHEMA) },
    messages: [{ role: "user", content }],
  });
  if (res.stop_reason !== "end_turn" || !res.parsed_output) throw new Error(`比對沒有得到結果（${res.stop_reason}）`);

  // 整理：編號對不上的丟掉，照片編號不存在的清空
  const out = res.parsed_output;
  const list = cands.map((_, i) => out.candidates.find((c) => c.index === i)).map((c, i) => c ? {
    index: i, verdict: c.verdict, summary: String(c.summary).slice(0, 80),
    differences: (c.differences || []).slice(0, 8).map((d) => ({
      part: String(d.part).slice(0, 20), in_model: String(d.in_model).slice(0, 60), in_photo: String(d.in_photo).slice(0, 60),
      severity: d.severity === "major" ? "major" : "minor", photo: shown.includes(d.photo) ? d.photo : "",
    })),
  } : null);
  if (list.some((c) => !c)) throw new Error("比對結果不完整");
  const rank = { close: 0, partly: 1, broken: 2 };
  let best = Number.isInteger(out.best) && list[out.best] ? out.best : 0;
  // 它選的那個如果自己判成比較差，以判定為準
  list.forEach((c, i) => { if (rank[c.verdict] < rank[list[best].verdict]) best = i; });
  return {
    at: Date.now(), by: res.model, best, candidates: list, photos: shown,
    unseen: (out.unseen || []).map((s) => String(s).slice(0, 16)).filter(Boolean).slice(0, 4),
    usage: { in: res.usage?.input_tokens ?? null, out: res.usage?.output_tokens ?? null },
  };
}
