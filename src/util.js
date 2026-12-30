// 共用小工具

// 誠實標示自己是誰，不假裝成瀏覽器或其他爬蟲
export const UA = "BaiBaiKan/0.1 (personal furniture preview tool)";

export const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });

export function newId() {
  const abc = "abcdefghijkmnpqrstuvwxyz23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(12));
  return [...bytes].map((b) => abc[b % abc.length]).join("");
}

export async function loadJob(env, id) {
  const obj = await env.BUCKET.get(`jobs/${id}.json`);
  return obj ? obj.json() : null;
}

export async function saveJob(env, job) {
  job.updated = Date.now();
  await env.BUCKET.put(`jobs/${job.id}.json`, JSON.stringify(job), {
    httpMetadata: { contentType: "application/json" },
  });
  return job;
}

// 讀出、修改、寫回
export async function patchJob(env, id, fn) {
  const job = await loadJob(env, id);
  if (!job) throw new Error("job not found");
  await fn(job);
  return saveJob(env, job);
}

export function toBase64(buf) {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export const squash = (s) => (s || "").replace(/\s+/g, " ").trim();

export function decodeEntities(s) {
  return (s || "")
    .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&nbsp;/g, " ");
}
