// Claude 幫忙的兩件事：在照片裡框出商品（給裁切和去背用），以及賣場沒寫尺寸時上網查原廠規格
// 需要 Worker 密鑰 ANTHROPIC_API_KEY。原則：查不到就說查不到，來源連結必須真的出現在搜尋結果裡
import Anthropic from "@anthropic-ai/sdk";
import { betaJSONSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/beta/json-schema";
import { UA, toBase64 } from "./util.js";

const MODEL = "claude-opus-5-6";
export const assistReady = (env) => !!env.ANTHROPIC_API_KEY;

async function imageBlock(env, im) {
  let buf, type = "image/jpeg";
  if (im.key) {
    const o = await env.BUCKET.get(im.key);
    if (!o) return null;
    buf = await o.arrayBuffer(); type = o.httpMetadata?.contentType || type;
  } else {
    const r = await fetch(im.url, { headers: { "user-agent": UA } });
    if (!r.ok) return null;
    type = (r.headers.get("content-type") || type).split(";")[0];
    buf = await r.arrayBuffer();
  }
  if (!/^image\/(jpeg|png|webp)$/.test(type) || buf.byteLength > 4_000_000) return null;
  return { type: "image", source: { type: "base64", media_type: type, data: toBase64(buf) } };
}

// ---------- 框出商品 ----------
const BOX_SCHEMA = {
  type: "object",
  properties: {
    found: { type: "boolean" },
    x1: { type: "integer" }, y1: { type: "integer" }, x2: { type: "integer" }, y2: { type: "integer" },
    whole: { type: "boolean" },
  },
  required: ["found", "x1", "y1", "x2", "y2", "whole"],
  additionalProperties: false,
};

// 回傳 { box: [x1, y1, x2, y2]（0 到 1000）, whole } 或 null（圖裡沒有這件商品）
export async function locate(env, title, im) {
  const block = await imageBlock(env, im);
  if (!block) return null;
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const res = await client.beta.messages.parse({
    model: MODEL,
    max_tokens: 4000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: "low", format: betaJSONSchemaOutputFormat(BOX_SCHEMA) },
    messages: [{ role: "user", content: [block, { type: "text", text: `這是商品「${title}」的照片。請框出商品本身。

規則：
- 只框一件。圖裡有好幾件（不同顏色、不同款）就框最完整、最靠前的那一件
- 不要把人、寵物、家具、擺在商品上面或旁邊的雜物、宣傳文字框進去
- 框要貼著商品的外緣，寧可稍微大一點，不能切到商品的任何一部分（腳、把手、線都算）
- 座標用 0 到 1000 的比例：x1 是左緣、y1 是上緣、x2 是右緣、y2 是下緣，以整張圖的寬和高為 1000
- whole：這一件有沒有完整入鏡
- 圖裡沒有這件商品（例如只有贈品或文字）就回 found=false，座標都填 0` }] }],
  });
  if (res.stop_reason !== "end_turn" || !res.parsed_output) return null;
  const o = res.parsed_output;
  const cl = (v) => Math.max(0, Math.min(1000, Math.round(v)));
  const box = [cl(o.x1), cl(o.y1), cl(o.x2), cl(o.y2)];
  if (!o.found || box[2] - box[0] < 40 || box[3] - box[1] < 40) return null;
  return { box, whole: !!o.whole };
}

// ---------- 查原廠尺寸 ----------
const DIM_SCHEMA = {
  type: "object",
  properties: {
    found: { type: "boolean" },
    width_cm: { type: ["number", "null"] }, depth_cm: { type: ["number", "null"] }, height_cm: { type: ["number", "null"] },
    quote: { type: "string" },
    source_url: { type: "string" },
    source_name: { type: "string" },
    official: { type: "boolean" },
    model: { type: "string" },
    exact: { type: "boolean" },
  },
  required: ["found", "width_cm", "depth_cm", "height_cm", "quote", "source_url", "source_name", "official", "model", "exact"],
  additionalProperties: false,
};

// 回傳 { found, width_cm, depth_cm, height_cm, quote, source_url, source_name, official, model } 或 { found: false, why }
export async function lookupDims(env, job) {
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const p = job.product, f = job.facts || {};
  const messages = [{ role: "user", content: `賣場頁面沒有寫這件商品的外觀尺寸，請上網查。

商品名稱（賣場標題）：${p.title}
${f.variants?.length ? `款式：${f.variants.join("、")}\n` : ""}
要找的是這個型號「整件商品擺好之後」的外框尺寸：寬、深、高，單位公分。

規則：
- 優先找原廠官網的規格頁或說明書，其次是大型通路的規格表。official 只有來源是原廠自己的網站才填 true
- 型號要對得上。不確定是不是同一件就回 found=false
- 只接受來源上明確寫出的數字，不要推算、不要用包裝箱尺寸、不要用濾網或配件的尺寸充當整機
- 來源寫毫米就換算成公分。高是直立擺放時的高度；來源沒有分寬和深、只給兩個數字時，缺的那一個填 null
- quote 逐字抄下來源上寫尺寸的那一小段原文（不要翻譯、不要改寫）
- source_url 填妳實際看到這段文字的那一頁網址，必須是搜尋結果裡出現過的網址
- source_name 是網站名稱，例如「Dyson 台灣官網」
- model 填來源頁面上寫的型號，十五個字以內
- exact：來源的型號和這件商品完全相同才填 true。只找到同系列、共用零件的另一個型號時可以回報，但 exact 要填 false
- 圓形的東西來源只給直徑時，寬和深都填直徑
- 查不到就 found=false，其餘填 null 或空字串` }];

  let res, seen = new Set();
  for (let turn = 0; turn < 4; turn++) {
    res = await client.beta.messages.create({
      model: MODEL,
      max_tokens: 8000,
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      tools: [{ type: "web_search_20260318", name: "web_search", max_uses: 3 }],
      output_config: { effort: "medium", format: { type: "json_schema", schema: DIM_SCHEMA } },
      messages,
    });
    // 記下搜尋結果裡真的出現過的網址，之後用來核對來源
    for (const b of res.content) if (b.type === "web_search_tool_result" && Array.isArray(b.content)) for (const r of b.content) if (r?.url) seen.add(r.url);
    if (res.stop_reason !== "pause_turn") break;
    messages.push({ role: "assistant", content: res.content });
  }
  if (res.stop_reason !== "end_turn") return { found: false, why: `查詢沒有完成（${res.stop_reason}）` };
  const text = [...res.content].reverse().find((b) => b.type === "text")?.text;
  let o;
  try { o = JSON.parse(text); } catch { return { found: false, why: "查詢的回覆讀不懂" }; }
  if (!o.found) return { found: false, why: "沒有找到型號對得上的尺寸" };

  const num = (v) => (Number.isFinite(+v) && +v > 0 && +v < 1000 ? Math.round(+v * 10) / 10 : null);
  const out = {
    found: true, width_cm: num(o.width_cm), depth_cm: num(o.depth_cm), height_cm: num(o.height_cm),
    quote: String(o.quote || "").slice(0, 200), source_url: String(o.source_url || ""), source_name: String(o.source_name || "").slice(0, 40),
    official: !!o.official, model: String(o.model || "").slice(0, 40), exact: !!o.exact,
    usage: { in: res.usage?.input_tokens ?? null, out: res.usage?.output_tokens ?? null, searches: res.usage?.server_tool_use?.web_search_requests ?? null },
  };
  if (!out.width_cm && !out.height_cm) return { found: false, why: "找到的頁面沒有寫出數字" };
  // 來源連結必須真的出現在搜尋結果裡，對不上就不採用
  const norm = (u) => String(u).replace(/^https?:\/\/(www\.)?/, "").replace(/[#?].*$/, "").replace(/\/$/, "").toLowerCase();
  if (!/^https:\/\//.test(out.source_url) || ![...seen].some((u) => norm(u) === norm(out.source_url))) return { found: false, why: "查到的數字對不到來源網頁，沒有採用" };
  return out;
}
