// 去背：先請 Claude 框出商品在圖裡的位置，裁到那個範圍，再用 Cloudflare 的影像服務去背
// 整張圖直接去背會抓錯主體（照片裡有寵物、有另一件商品時），所以一定先裁
// 頁面顯示和做模型用的是同一張，做過的存在 R2
import { UA, loadJob, patchJob } from "./util.js";
import { locate, assistReady } from "./assist.js";

// 回傳 PNG 的位元組；這張圖不在這筆工作裡就回 null
export async function makeCut(env, id, iid) {
  let job = await loadJob(env, id);
  const im = job?.product?.images?.find((i) => i.id === iid);
  if (!im) return null;
  // 她自己框過的那張就用她框的
  const own = job.hero?.image === iid && job.hero.key ? job.hero.key : null;
  const key = `cut6/${id}-${iid}${own ? "-" + own.replace(/\W/g, "").slice(-14) : ""}.png`;
  const had = await env.BUCKET.get(key);
  if (had) return had.arrayBuffer();

  let buf;
  if (own || im.key) buf = await (await env.BUCKET.get(own || im.key))?.arrayBuffer();
  else { const r = await fetch(im.url, { headers: { "user-agent": UA } }); if (r.ok) buf = await r.arrayBuffer(); }
  if (!buf) throw new Error("讀不到照片");
  const stream = () => new Blob([buf]).stream();

  // 商品的位置：每張圖只問 Claude 一次，結果寫回這筆工作
  let look = job.looks?.[iid];
  if (!own && look && !look.by && assistReady(env)) {
    const hit = await locate(env, job.facts?.short_name || job.product.title, im).catch(() => undefined);
    if (hit !== undefined) {
      await patchJob(env, id, (j) => { const l = j.looks?.[iid]; if (!l) return; l.by = hit ? "claude" : "claude-none"; if (hit) { l.box = hit.box; l.whole_visible = hit.whole; } });
      if (hit) look = { ...look, box: hit.box };
    }
  }

  const t = { segment: "foreground", width: 900, height: 900, fit: "scale-down" };
  const box = own ? null : look?.box;
  if (box && (box[2] - box[0] < 940 || box[3] - box[1] < 940)) {
    const { width: w, height: h } = await env.IMAGES.info(stream());
    const pad = 40, cl = (v) => Math.max(0, Math.min(1000, v));
    const [x1, y1, x2, y2] = [cl(box[0] - pad), cl(box[1] - pad), cl(box[2] + pad), cl(box[3] + pad)];
    if (w && h && x2 - x1 > 80 && y2 - y1 > 80) t.trim = { left: Math.round((x1 / 1000) * w), top: Math.round((y1 / 1000) * h), right: Math.round(((1000 - x2) / 1000) * w), bottom: Math.round(((1000 - y2) / 1000) * h) };
  }
  const out = await env.IMAGES.input(stream()).transform(t).output({ format: "image/png" });
  const res = await out.response().arrayBuffer();
  await env.BUCKET.put(key, res, { httpMetadata: { contentType: "image/png" } });
  return res;
}
