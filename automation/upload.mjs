// Laedt Slideshows aus automation/queue.json als Entwuerfe (MEDIA_UPLOAD) in TikTok hoch,
// bis TikTok das Pending-Limit meldet. Status landet in automation/status.json.
// Laeuft als GitHub Action, damit Nils' PC nicht an sein muss.
import fs from "fs";
import crypto from "crypto";

const CLIENT_KEY = process.env.TIKTOK_CLIENT_KEY || "sbaw4r9cw3qc6maat7";
const CLIENT_SECRET = process.env.TIKTOK_CLIENT_SECRET;
const PAGES_BASE = (process.env.PAGES_BASE_URL || "https://njackel9-sudo.github.io/tiktok-slides").replace(/\/$/, "");
const QUEUE = "automation/queue.json";
const STATUS = "automation/status.json";
const TOKEN_STORE = "automation/token.enc";
const MAX_PER_RUN = Number(process.env.MAX_PER_RUN || 6);

if (!CLIENT_SECRET) { console.error("Secret TIKTOK_CLIENT_SECRET fehlt"); process.exit(1); }

// Refresh-Token verschluesselt im Repo halten (Schluessel = Hash des Client-Secrets), damit
// ein von TikTok rotierter Refresh-Token den naechsten Lauf ueberlebt.
const KEY = crypto.createHash("sha256").update("tokenstore:" + CLIENT_SECRET).digest();
function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", KEY, iv);
  const enc = Buffer.concat([c.update(text, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), enc]).toString("base64");
}
function decrypt(b64) {
  const raw = Buffer.from(b64, "base64");
  const d = crypto.createDecipheriv("aes-256-gcm", KEY, raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8");
}

async function getAccessToken() {
  const candidates = [];
  if (fs.existsSync(TOKEN_STORE)) { try { candidates.push(decrypt(fs.readFileSync(TOKEN_STORE, "utf8").trim())); } catch (e) { console.log("token.enc nicht lesbar, nutze Secret"); } }
  if (process.env.TIKTOK_REFRESH_TOKEN) candidates.push(process.env.TIKTOK_REFRESH_TOKEN.trim());
  for (const rt of candidates) {
    const r = await fetch("https://open.tiktokapis.com/v2/oauth/token/", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_key: CLIENT_KEY, client_secret: CLIENT_SECRET, grant_type: "refresh_token", refresh_token: rt })
    });
    const d = await r.json();
    if (d.access_token) {
      if (d.refresh_token) fs.writeFileSync(TOKEN_STORE, encrypt(d.refresh_token) + "\n");
      return d.access_token;
    }
    console.log("Refresh fehlgeschlagen:", d.error || r.status, d.error_description || "");
  }
  return null;
}

const queue = JSON.parse(fs.readFileSync(QUEUE, "utf8"));
const status = fs.existsSync(STATUS) ? JSON.parse(fs.readFileSync(STATUS, "utf8")) : {};
const save = () => fs.writeFileSync(STATUS, JSON.stringify(status, null, 1) + "\n");
const st = (id) => status[id] || { status: "queued", attempts: 0 };

const todo = queue.items.filter(it => st(it.id).status === "queued");
console.log("In der Queue:", todo.length);
if (!todo.length) process.exit(0);

const token = await getAccessToken();
if (!token) {
  status._last_error = { at: new Date().toISOString(), error: "token_refresh_failed" };
  save();
  console.error("Kein Access-Token. TikTok-Login erneuern.");
  process.exit(0);
}

let done = 0;
for (const it of todo) {
  if (done >= MAX_PER_RUN) break;
  const urls = it.slides.map(s => PAGES_BASE + "/" + s);
  let live = false;
  try { live = (await fetch(urls[urls.length - 1], { method: "HEAD" })).ok; } catch (e) {}
  if (!live) { console.log("Noch nicht auf Pages:", it.id); continue; }

  const s = st(it.id);
  const description = (it.showcase ? "✂️ Showcase: " + it.showcase + " ✂️\n\n" : "") + it.caption;
  let result;
  try {
    const res = await fetch("https://open.tiktokapis.com/v2/post/publish/content/init/", {
      method: "POST",
      headers: { "Authorization": "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify({
        media_type: "PHOTO",
        post_mode: "MEDIA_UPLOAD",
        post_info: { title: it.title.slice(0, 90), description },
        source_info: { source: "PULL_FROM_URL", photo_cover_index: 0, photo_images: urls }
      })
    });
    result = await res.json();
  } catch (e) {
    // Unklar, ob TikTok den Entwurf angelegt hat: nicht automatisch wiederholen
    status[it.id] = { ...s, status: "check", error: String(e), at: new Date().toISOString() };
    save();
    continue;
  }
  const code = result?.error?.code;
  console.log(it.id, "->", code, result?.data?.publish_id || "");
  if (code === "ok" && result?.data?.publish_id) {
    status[it.id] = { status: "uploaded", publish_id: result.data.publish_id, uploaded_at: new Date().toISOString() };
    done++;
  } else if (/pending/i.test(code || "") || /pending/i.test(result?.error?.message || "")) {
    status._last_limit = new Date().toISOString();
    save();
    console.log("Entwurfs-Limit erreicht, naechster Lauf macht weiter.");
    break;
  } else {
    const attempts = (s.attempts || 0) + 1;
    status[it.id] = { status: attempts >= 3 ? "failed" : "queued", attempts, error: code + ": " + (result?.error?.message || ""), at: new Date().toISOString() };
  }
  save();
}
save();
console.log("Hochgeladen in diesem Lauf:", done);
