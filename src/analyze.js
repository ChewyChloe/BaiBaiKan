// 看圖、整理規格與功能、挑照片
// 原則：只寫資料裡有的，每一項附逐字出處；核對不到原文的項目會被標記或丟掉
import { UA, toBase64, squash } from "./util.js";

const MODEL = "@cf/qwen/qwen3.8-27b";

async function ask(env, messages, schema, maxTokens = 700) {
  const r = await env.AI.run(MODEL, {
    messages,
    max_tokens: maxTokens,
    temperature: 0,
    chat_template_kwargs: { enable_thinking: false },
    response_format: { type: "json_schema", json_schema: { name: "out", schema } },
  });
  const text = r?.choices?.[0]?.message?.content ?? r?.response ?? "";
  try { return JSON.parse(typeof text === "string" ? text : JSON.stringify(text)); } catch { return null; }
}

async function imageDataUri(env, image) {
  let buf, type = "image/jpeg";
  if (image.key) {
    const obj = await env.BUCKET.get(image.key);
    if (!obj) return null;
    buf = await obj.arrayBuffer();
    type = obj.httpMetadata?.contentType || type;
  } else {
    const r = await fetch(image.small || image.url, { headers: { "user-agent": UA } });
    if (!r.ok) return null;
    type = (r.headers.get("content-type") || type).split(";")[0];
    buf = await r.arrayBuffer();
  }
  if (!/^image\/(jpeg|png|webp)$/.test(type) || buf.byteLength > 1_400_000) return null;
  return `data:${type};base64,${toBase64(buf)}`;
}

const LOOK_SCHEMA = {
  type: "object",
  properties: {
    kind: { type: "string", enum: ["whole_product", "part_closeup", "size_chart", "text_banner", "in_room", "other"] },
    product_count: { type: "integer" },
    whole_visible: { type: "boolean" },
    plain_background: { type: "boolean" },
    overlay_text: { type: "boolean" },
    props_on_product: { type: "boolean" },
    view: { type: "string", enum: ["front", "three_quarter", "side", "back", "top", "unclear"] },
    color_material: { type: "string" },
    readable_text: { type: "string" },
    box: { type: "array", items: { type: "integer" }, minItems: 4, maxItems: 4 },
  },
  required: ["kind", "product_count", "whole_visible", "plain_background", "overlay_text", "props_on_product", "view", "color_material", "readable_text", "box"],
};

export async function lookAtImage(env, image, title) {
  const uri = await imageDataUri(env, image);
  if (!uri) return null;
  const who = image.src === "buyer" ? "買家在評價裡附的實拍照片" : "賣場提供的商品圖";
  const prompt = `這是「${title}」的${who}。請只描述圖上真的看得到的東西，不要推測、不要美化。
kind：whole_product 整件商品的照片；part_closeup 局部特寫；size_chart 標了尺寸的圖；text_banner 以文字宣傳為主的圖；in_room 放在居家場景裡；other 其他。
product_count：圖中出現幾件這項商品（不同顏色各算一件）。
whole_visible：是否至少有一件完整入鏡、沒被裁切或遮住。
plain_background：背景是否為單純的白色或純色。
overlay_text：圖上是否疊了宣傳文字、標籤或箭頭。
props_on_product：商品上是否擺了不屬於商品的東西（書、杯子、筆電、人）。
view：拍攝角度。
color_material：用一句平實的話寫出看得到的顏色與材質，例如「深胡桃木紋桌面、黑色金屬腳」。
readable_text：逐字抄下圖上所有尺寸數字與文字，沒有就留空字串。
box：最完整那一件商品的外框 [x1, y1, x2, y2]，以 0 到 1000 的比例座標表示。`;
  const out = await ask(env, [{ role: "user", content: [{ type: "text", text: prompt }, { type: "image_url", image_url: { url: uri } }] }], LOOK_SCHEMA, 500);
  if (!out) return null;
  if (!Array.isArray(out.box) || out.box.length !== 4) out.box = [0, 0, 1000, 1000];
  return out;
}

const FACTS_SCHEMA = {
  type: "object",
  properties: {
    short_name: { type: "string" },
    dims: {
      type: "object",
      properties: {
        width_cm: { type: ["number", "null"] }, depth_cm: { type: ["number", "null"] }, height_cm: { type: ["number", "null"] },
        scope: { type: "string", enum: ["whole", "part", "unsure"] },
        quote: { type: "string" }, how: { type: "string" },
      },
      required: ["width_cm", "depth_cm", "height_cm", "scope", "quote", "how"],
    },
    adjustable: {
      type: "array",
      items: {
        type: "object",
        properties: { part: { type: "string" }, min: { type: ["number", "null"] }, max: { type: ["number", "null"] }, unit: { type: "string" }, quote: { type: "string" } },
        required: ["part", "min", "max", "unit", "quote"],
      },
    },
    functions: { type: "array", items: { type: "object", properties: { what: { type: "string" }, quote: { type: "string" } }, required: ["what", "quote"] } },
    materials: { type: "array", items: { type: "object", properties: { what: { type: "string" }, quote: { type: "string" } }, required: ["what", "quote"] } },
    variants: { type: "array", items: { type: "string" } },
    buyer_points: {
      type: "array",
      items: { type: "object", properties: { point: { type: "string" }, tone: { type: "string", enum: ["good", "bad", "neutral"] }, quote: { type: "string" } }, required: ["point", "tone", "quote"] },
    },
    missing: { type: "array", items: { type: "string" } },
  },
  required: ["short_name", "dims", "adjustable", "functions", "materials", "variants", "buyer_points", "missing"],
};

export async function readFacts(env, product, looks) {
  const imageText = product.images
    .map((im) => ({ im, t: squash(looks[im.id]?.readable_text) }))
    .filter((x) => x.t)
    .map((x) => `【圖 ${x.im.id}】${x.t}`).join("\n");
  const reviewText = [...(product.reviews || [])].filter((r) => r.text).sort((a, b) => (b.hasPhoto ? 1 : 0) - (a.hasPhoto ? 1 : 0) || (a.stars ?? 5) - (b.stars ?? 5)).slice(0, 18)
    .map((r) => `【${r.stars ?? "?"} 星${r.variant ? "・" + r.variant : ""}】${r.text}`).join("\n");
  const source = [product.text, imageText && `--- 圖上讀到的文字 ---\n${imageText}`, reviewText && `--- 買家留言 ---\n${reviewText}`].filter(Boolean).join("\n\n");

  const prompt = `以下是一件商品的賣場資料。請整理成規格，規則：
1. 只能寫資料裡有的內容。每一項的 quote 必須是從資料裡逐字複製的一小段，不能改寫。
2. 資料裡沒有的就留 null 或空陣列，並在 missing 列出沒寫到的重要項目，每項八個字以內的名詞（例如「整件外框寬度」「承重」「材質」），不要寫理由。
3. 不要加形容詞，不要替商品說好話。功能用平實的動詞描述，例如「桌面可傾斜」「高度可調」「可摺疊收納」。
4. dims 是商品擺好之後的整體外框，單位公分：width_cm 左右最寬、depth_cm 前後最深、height_cm 高度。如果高度可調，height_cm 填 null，並把範圍寫進 adjustable。scope 說明這組數字指的是什麼：whole 是資料明確寫了整件的外框；part 是只有某個部位的尺寸（例如只有桌面、只有座面）；unsure 是看不出來。賣場標題裡的尺寸多半只是主要部位，沒有明講是整件就不要填 whole。how 用一句三十字以內的話說明數字取自哪裡；不確定的數字填 null，不要猜。
5. adjustable 列出所有可以伸縮、升降、調角度、摺疊的部位，有數字範圍就填 min 與 max。
6. variants 是可選的顏色或款式。
7. buyer_points 只根據買家留言，最多八點。抱怨、瑕疵、缺點全部都要列而且排在前面，不可省略；稱讚的合併成兩三點即可，物流與客服不必列。
8. short_name 是十個字以內的品名，不含品牌口號與宣傳詞。

資料：
${source}`;
  const out = await ask(env, [{ role: "user", content: prompt }], FACTS_SCHEMA, 1400);
  if (!out) return null;

  // 核對出處：quote 必須真的出現在資料裡
  const flat = source.replace(/\s+/g, "");
  const found = (q) => !!q && flat.includes(String(q).replace(/\s+/g, ""));
  const keep = (arr) => (arr || []).filter((x) => found(x.quote));
  out.dims.verified = found(out.dims.quote);
  out.adjustable = keep(out.adjustable);
  out.functions = keep(out.functions);
  out.materials = keep(out.materials).filter((x) => !/^(其他|其它|無|不明)$/.test(squash(x.what)) && !/(其他|其它|不明)$/.test(squash(x.quote)));
  out.missing = (out.missing || []).map(squash).filter((x) => x && x.length <= 14).slice(0, 6);
  out.dims.how = squash(out.dims.how).slice(0, 60);
  out.buyer_points = keep(out.buyer_points);
  out.raw_dimension_text = imageText;
  return out;
}

// 挑一張最適合做模型的照片：完整、單件、背景乾淨、沒有疊字、沒有擺雜物
export function pickHero(product, looks) {
  const scored = [];
  for (const im of product.images) {
    const a = looks[im.id];
    if (!a) continue;
    let s = 0;
    if (a.kind === "whole_product") s += 4; else if (a.kind === "in_room") s += 1; else s -= 6;
    if (a.whole_visible) s += 3; else s -= 3;
    if (a.product_count === 1) s += 3; else if (a.product_count > 1) s -= 1;
    if (a.plain_background) s += 2;
    if (!a.overlay_text) s += 2; else s -= 2;
    if (!a.props_on_product) s += 1;
    if (a.view === "three_quarter") s += 2; else if (a.view === "front") s += 1; else if (a.view === "top" || a.view === "unclear") s -= 1;
    if (im.src === "official") s += 1;
    scored.push({ id: im.id, score: s });
  }
  scored.sort((x, y) => y.score - x.score);
  const best = scored[0];
  if (!best) return { hero: null, clean: false, ranked: [] };
  const a = looks[best.id];
  const clean = a.kind === "whole_product" && a.whole_visible && a.product_count === 1 && !a.overlay_text && a.plain_background;
  const caveats = [];
  if (a.product_count > 1) caveats.push("這張照片裡有不只一件商品，需要框出要做的那一件");
  if (a.overlay_text) caveats.push("照片上疊了文字，可能會被做進模型表面");
  if (a.props_on_product) caveats.push("商品上擺了雜物，會一起被做進模型");
  if (!a.plain_background) caveats.push("背景不是純色，輪廓可能不準");
  return { hero: best.id, clean, caveats, ranked: scored.slice(0, 8) };
}

// 第二張候選：另一張拍到整件、只有一件、沒有疊字的照片（跟第一張不同張）
export function pickSecond(product, looks, heroId) {
  const ok = (id) => {
    const a = looks[id];
    return a && id !== heroId && a.whole_visible && a.product_count === 1 && !a.overlay_text && (a.kind === "whole_product" || a.kind === "in_room");
  };
  const scored = pickHero(product, looks).ranked.map((r) => r.id).filter(ok);
  return scored[0] || null;
}
