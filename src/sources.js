// 從商品連結取得：標題、圖片（官方圖、說明圖、買家實拍）、規格文字、買家留言
import { UA, squash, decodeEntities } from "./util.js";

const get = (url, accept = "*/*") => fetch(url, { headers: { "user-agent": UA, accept }, redirect: "follow" });

export function detect(rawUrl) {
  let u;
  try { u = new URL(rawUrl); } catch { return { platform: "invalid" }; }
  if (!/^https?:$/.test(u.protocol)) return { platform: "invalid" };
  const host = u.hostname.toLowerCase();
  if (host.endsWith("pchome.com.tw")) {
    const m = u.pathname.match(/\/prod\/([A-Za-z0-9]{6}-[A-Za-z0-9]{9})/);
    if (m) return { platform: "pchome", id: m[1].toUpperCase(), url: `https://24h.pchome.com.tw/prod/${m[1].toUpperCase()}` };
  }
  if (host.endsWith("momoshop.com.tw") || host.endsWith("momo.dm")) return { platform: "momo", url: u.href };
  if (/(^|\.)shopee\.tw$/.test(host) || host === "shp.ee" || host === "s.shopee.tw") return { platform: "shopee", url: u.href };
  return { platform: "other", url: u.href };
}

const jsonp = async (url) => {
  const r = await get(url);
  if (!r.ok) return null;
  const t = await r.text();
  const m = t.match(/x\(([\s\S]*)\);\}catch/);
  try { return JSON.parse(m ? m[1] : t); } catch { return null; }
};

// ---------- PChome：使用它自己公開給網頁用的資料介面 ----------
export async function readPchome(id) {
  const flat = id.replace("-", "");
  const api = "https://ecapi-cdn.pchome.com.tw";
  const [prod, desc, intro, page, ...reviewPages] = await Promise.all([
    jsonp(`${api}/ecshop/prodapi/v2/prod/${id}&fields=Id,Name,Nick,Price,Pic&_callback=x`),
    jsonp(`${api}/cdn/ecshop/prodapi/v2/prod/${id}/desc&fields=Id,Stmt,Equip,Remark,Slogan&_callback=x`),
    jsonp(`${api}/cdn/ecshop/prodapi/v2/prod/${id}/intro&fields=Pic,Pstn,Intro,Sort&_callback=x`),
    get(`https://24h.pchome.com.tw/prod/${id}`, "text/html").then((r) => (r.ok ? r.text() : "")),
    ...[1, 2, 3].map((p) =>
      get(`${api}/fsapi/reviews/${id}/comments?type=all&category=best&attachment=&page=${p}&limit=10`)
        .then((r) => (r.ok ? r.json() : null)).catch(() => null)),
  ]);

  const p = prod && Object.values(prod)[0];
  if (!p) return { blocked: true, reason: "PChome 沒有回傳這個商品的資料，可能已下架或連結有誤" };

  const img = (path) => `https://img.pchome.com.tw/cs${path}`;
  const images = [];
  const seen = new Set();
  const add = (url, src, extra = {}) => {
    if (!url || seen.has(url) || /\.gif($|\?)/i.test(url)) return;
    seen.add(url);
    images.push({ id: `${src[0]}${images.filter((i) => i.src === src).length + 1}`, url, small: `${url}?width=640`, src, ...extra });
  };

  // 商品主圖組
  if (p.Pic?.B) add(img(p.Pic.B), "official");
  const re = new RegExp(`img\\.pchome\\.com\\.tw/cs(/items/${flat}/l?\\d{6}_\\d+\\.(?:jpe?g|png|webp))`, "g");
  for (const m of page.matchAll(re)) add(img(m[1]), "official");
  // 說明區的長圖（尺寸圖通常在這裡）
  for (const row of (intro && Object.values(intro)[0]) || []) if (row.Pic) add(img(row.Pic), "detail");

  // 買家評價與實拍
  const reviews = [];
  let reviewTotal = 0, reviewAvg = null;
  for (const pg of reviewPages) {
    if (!pg) continue;
    reviewTotal = pg.Total || reviewTotal;
    reviewAvg = pg.AvgLikes ?? reviewAvg;
    for (const r of pg.Rows || []) {
      const text = squash(r.Comments?.User);
      const pics = r.Attachments?.PicUrl || [];
      if (!text && !pics.length) continue;
      reviews.push({ text, stars: r.QualityLikes, variant: r.SpecName || "", date: r.ReviewsDate, pics });
    }
  }
  for (const r of reviews) for (const u of r.pics) if (images.filter((i) => i.src === "buyer").length < 8) add(u, "buyer", { variant: r.variant, note: r.text });

  // 規格文字：標題、簡介、規格表、圖片替代文字、備註
  const parts = [`商品名稱：${p.Name}`];
  const meta = page.match(/<meta name="description" content="([^"]*)"/);
  if (meta) parts.push(`簡介：${decodeEntities(meta[1])}`);
  for (const m of page.matchAll(/<th[^>]*>([\s\S]*?)<\/th>\s*<td[^>]*>([\s\S]*?)<\/td>/g)) {
    const k = squash(decodeEntities(m[1].replace(/<[^>]+>/g, " ")));
    const v = squash(decodeEntities(m[2].replace(/<[^>]+>/g, " ")));
    if (k && v && v.length < 400) parts.push(`${k}：${v}`);
  }
  const alts = new Set();
  for (const m of page.matchAll(/alt="([^"]{8,600})"/g)) {
    const a = decodeEntities(m[1]);
    if (/(\d\s*(cm|mm|公分|公斤|kg))|尺寸/i.test(a)) alts.add(squash(a));
  }
  for (const a of alts) parts.push(`圖片文字：${a}`);
  const d = desc && Object.values(desc)[0];
  if (d?.Remark) parts.push(`備註：${squash(d.Remark)}`);
  if (d?.Slogan && squash(d.Slogan)) parts.push(`標語：${squash(d.Slogan)}`);

  return {
    title: p.Name,
    price: p.Price?.P ?? null,
    images,
    text: [...new Set(parts)].join("\n").slice(0, 6000),
    reviews: reviews.slice(0, 20).map(({ pics, ...r }) => ({ ...r, hasPhoto: pics.length > 0 })),
    reviewTotal, reviewAvg,
  };
}

// ---------- 其他網站：只做一次普通、誠實的讀取，被擋就照實說 ----------
export async function readGeneric(url) {
  let r;
  try { r = await get(url, "text/html"); } catch { return { blocked: true, reason: "連不上這個網站" }; }
  if (!r.ok) return { blocked: true, reason: `這個網站不讓外部程式讀取（回應 ${r.status}）` };
  const html = (await r.text()).slice(0, 1_500_000);
  const base = r.url || url;
  const abs = (s) => { try { return new URL(decodeEntities(s), base).href; } catch { return null; } };
  const metaOf = (prop) => {
    const m = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]*content=["']([^"']*)["']`, "i"))
      || html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${prop}["']`, "i"));
    return m ? decodeEntities(m[1]) : "";
  };
  const images = [];
  const seen = new Set();
  const add = (u, src) => {
    const a = u && abs(u);
    if (!a || seen.has(a) || /\.(svg|gif)($|\?)/i.test(a) || images.length >= 14) return;
    seen.add(a);
    images.push({ id: `${src[0]}${images.length + 1}`, url: a, small: a, src });
  };
  let title = metaOf("og:title") || squash((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1]);
  const parts = [];
  for (const m of html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    let data; try { data = JSON.parse(m[1]); } catch { continue; }
    for (const node of [].concat(data["@graph"] || data)) {
      if (!node || !/Product/i.test([].concat(node["@type"] || []).join(","))) continue;
      title = node.name || title;
      for (const i of [].concat(node.image || [])) add(typeof i === "string" ? i : i?.url, "official");
      if (node.description) parts.push(`簡介：${squash(node.description)}`);
      for (const k of ["width", "depth", "height", "weight", "material", "color"]) {
        const v = node[k]; if (v) parts.push(`${k}：${typeof v === "object" ? `${v.value ?? ""}${v.unitText || v.unitCode || ""}` : v}`);
      }
      for (const ap of [].concat(node.additionalProperty || [])) if (ap?.name) parts.push(`${ap.name}：${ap.value}`);
    }
  }
  add(metaOf("og:image"), "official");
  for (const m of html.matchAll(/<img[^>]+(?:data-src|src)=["']([^"']+)["'][^>]*>/gi)) {
    if (/(sprite|icon|logo|avatar|banner|pixel|badge)/i.test(m[0])) continue;
    add(m[1], "official");
  }
  if (!images.length) return { blocked: true, reason: "讀得到網頁，但裡面沒有商品圖片（多半是要靠程式載入的頁面）" };
  const body = squash(decodeEntities(html.replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ")));
  const desc = metaOf("og:description") || metaOf("description");
  return {
    title,
    price: null,
    images,
    text: [`商品名稱：${title}`, desc && `簡介：${desc}`, ...parts, `頁面文字：${body.slice(0, 4000)}`].filter(Boolean).join("\n").slice(0, 6000),
    reviews: [], reviewTotal: 0, reviewAvg: null,
  };
}

// ---------- 從她自己的 Safari 頁面帶過來的內容（捷徑的進階版） ----------
export function fromCapture(page) {
  const images = [];
  const seen = new Set();
  for (const i of (page.images || []).slice(0, 60)) {
    if (!i?.src || seen.has(i.src) || !/^https?:/.test(i.src) || (i.w && i.w < 240)) continue;
    seen.add(i.src);
    const src = i.buyer ? "buyer" : "official";
    if (images.filter((x) => x.src === src).length >= (src === "buyer" ? 8 : 12)) continue;
    images.push({ id: `${src[0]}${images.length + 1}`, url: i.src, small: i.src, src, note: i.buyer ? squash(i.alt || "") : undefined });
  }
  if (!images.length) return { blocked: true, reason: "頁面上沒有抓到夠大的商品圖片" };
  return {
    title: squash(page.title || ""),
    price: null,
    images,
    text: [`商品名稱：${squash(page.title || "")}`, `頁面文字：${squash(page.text || "").slice(0, 5500)}`].join("\n"),
    reviews: (page.reviews || []).slice(0, 20).map((t) => ({ text: squash(String(t)).slice(0, 300), stars: null, variant: "", hasPhoto: false })),
    reviewTotal: 0, reviewAvg: null,
  };
}
