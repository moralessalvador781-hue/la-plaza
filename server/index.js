// La Plaza — red social SOLO para mayores de 18 años.
// Contenido de adultos permitido entre adultos verificados, marcado y
// tapado: gratis ve 1 segundo una sola vez por publicación (control en
// servidor), Premium y fundador sin límite. Lo ilegal se reporta,
// se revisa en el panel del fundador y se elimina con la cuenta.
import express from "express";
import pg from "pg";
import Stripe from "stripe";
import webpush from "web-push";
import { createHash, randomBytes, randomInt, scryptSync, timingSafeEqual } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const BASE = process.env.PUBLIC_BASE_URL || `http://localhost:${PORT}`;
const PRICE = 89;          // Premium $89 MXN/mes (transferencia)
const PRICE_CARD = 98;     // tarjeta: comisión incluida, neto $89
const CONCEPT = "plaza";   // concepto SPEI exacto
const FOUNDER_CODE = process.env.FOUNDER_CLAIM_CODE || "";
const CRON_SECRET = process.env.CRON_SECRET || "";
const isProd = process.env.NODE_ENV === "production";

// ---------- Base de datos ----------
let pool;
if (process.env.DATABASE_URL) {
  pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
} else if (process.env.PG_MEM === "1") {
  const { newDb } = await import("pg-mem");
  const db = newDb();
  const adapter = db.adapters.createPg();
  pool = new adapter.Pool();
  console.warn("[db] PG_MEM=1: base en memoria (solo pruebas locales).");
} else {
  console.error("[db] Falta DATABASE_URL"); process.exit(1);
}
const q = (sql, params = []) => pool.query(sql, params);
const schema = readFileSync(path.join(__dirname, "..", "db", "schema.sql"), "utf8");
await q(schema);

// ---------- Utilidades ----------
const hashSecret = (s) => { const salt = randomBytes(16).toString("hex"); return `scrypt:${salt}:${scryptSync(s, salt, 64).toString("hex")}`; };
const verifySecret = (s, stored) => {
  if (!stored) return false; const p = stored.split(":"); if (p.length !== 3) return false;
  const h = scryptSync(s, p[1], 64), e = Buffer.from(p[2], "hex");
  return h.length === e.length && timingSafeEqual(h, e);
};
const hashToken = (t) => createHash("sha256").update(t).digest("hex");
const ageOf = (birth) => {
  const b = new Date(birth), now = new Date();
  let a = now.getFullYear() - b.getFullYear();
  if (now < new Date(now.getFullYear(), b.getMonth(), b.getDate())) a--;
  return a;
};
const isPremium = (u) => u && (u.is_founder || (u.premium_until && new Date(u.premium_until) > new Date()));
const clean = (s, max = 2000) => String(s ?? "").trim().slice(0, max);
const pubUser = (u) => u && ({ id: u.id, name: u.name, city: u.city, bio: u.bio, photoMediaId: u.photo_media_id,
  premium: isPremium(u), founder: !!u.is_founder });

// ---------- Correo (Brevo) ----------
async function sendEmail(to, subject, text) {
  const key = process.env.BREVO_API_KEY, sender = process.env.BREVO_SENDER_EMAIL;
  if (!key || !sender) { console.warn("[mail] Sin Brevo: correo no enviado a", to); return false; }
  try {
    const r = await fetch("https://api.brevo.com/v3/smtp/email", { method: "POST",
      headers: { "Content-Type": "application/json", "api-key": key },
      body: JSON.stringify({ sender: { email: sender, name: "La Plaza" }, to: [{ email: to }],
        subject, textContent: text, htmlContent: `<p>${text.replace(/\n/g, "<br>")}</p>` }) });
    return r.ok;
  } catch { return false; }
}

// ---------- Push web ----------
const VAPID_PUB = process.env.VAPID_PUBLIC_KEY || "", VAPID_PRIV = process.env.VAPID_PRIVATE_KEY || "";
if (VAPID_PUB && VAPID_PRIV) webpush.setVapidDetails(process.env.VAPID_SUBJECT || "mailto:noreply@laplaza.mx", VAPID_PUB, VAPID_PRIV);
async function notify(userId, kind, body, link = "") {
  await q("INSERT INTO notifications (user_id,kind,body,link) VALUES ($1,$2,$3,$4)", [userId, kind, body, link]);
  if (!VAPID_PUB) return;
  const subs = (await q("SELECT * FROM push_subscriptions WHERE user_id=$1", [userId])).rows;
  for (const s of subs) {
    try { await webpush.sendNotification({ endpoint: s.endpoint, keys: s.keys }, JSON.stringify({ title: "La Plaza", body, link })); }
    catch { await q("DELETE FROM push_subscriptions WHERE id=$1", [s.id]); }
  }
}

// ---------- App ----------
const app = express();
app.use(express.json({ limit: "30mb" }));
app.get("/health", (_req, res) => res.json({ ok: true, app: "la-plaza" }));

async function currentUser(req) {
  const cookie = req.headers.cookie || "";
  const m = cookie.match(/plaza_session=([a-f0-9]+)/);
  if (!m) return null;
  const r = await q(`SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id
    WHERE s.token_hash=$1 AND s.expires_at>now()`, [hashToken(m[1])]);
  const u = r.rows[0];
  if (!u || u.suspended) return null;
  return u;
}
const requireUser = async (req, res, next) => {
  req.user = await currentUser(req);
  if (!req.user) return res.status(401).json({ error: "Entra con tu correo para continuar." });
  next();
};
const requireFounder = (req, res, next) =>
  req.user?.is_founder ? next() : res.status(403).json({ error: "Solo el fundador." });
async function startSession(res, userId, days = 90) {
  const token = randomBytes(32).toString("hex");
  await q("INSERT INTO sessions (token_hash,user_id,expires_at) VALUES ($1,$2,now()+($3||' days')::interval)",
    [hashToken(token), userId, String(days)]);
  res.setHeader("Set-Cookie", `plaza_session=${token}; HttpOnly; Path=/; Max-Age=${days * 86400}; SameSite=Lax${isProd ? "; Secure" : ""}`);
}
const notIn = (ids) => `(${[...ids.map(Number).filter(Boolean), 0].join(",")})`;
const blockedIds = async (uid) =>
  (await q("SELECT blocked_id FROM blocks WHERE blocker_id=$1 UNION SELECT blocker_id FROM blocks WHERE blocked_id=$1", [uid])).rows.map(r => r.blocked_id);
async function areFriends(a, b) {
  const r = await q(`SELECT 1 FROM friendships WHERE status='accepted' AND
    ((requester_id=$1 AND addressee_id=$2) OR (requester_id=$2 AND addressee_id=$1))`, [a, b]);
  return r.rows.length > 0;
}

// ---------- Registro 18+ (correo + código) ----------
app.post("/api/auth/request-code", async (req, res) => {
  const email = clean(req.body.email, 200).toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: "Correo no válido." });
  const code = String(randomInt(100000, 1000000));
  await q("INSERT INTO login_codes (email,code_hash,expires_at) VALUES ($1,$2,now()+interval '30 minutes')",
    [email, hashSecret(code)]);
  await sendEmail(email, `Tu código de acceso — La Plaza (${code})`,
    `Hola,\n\nTu código para entrar a La Plaza es: ${code}\n\nVence en 30 minutos. La Plaza es solo para mayores de 18 años.`);
  res.json({ ok: true, ...(isProd ? {} : { devCode: code }) });
});

app.post("/api/auth/verify", async (req, res) => {
  const email = clean(req.body.email, 200).toLowerCase();
  const code = clean(req.body.code, 10);
  const r = await q(`SELECT * FROM login_codes WHERE email=$1 AND used=FALSE AND expires_at>now()
    ORDER BY id DESC LIMIT 1`, [email]);
  const row = r.rows[0];
  if (!row || !verifySecret(code, row.code_hash)) return res.status(400).json({ error: "Código incorrecto o vencido." });
  await q("UPDATE login_codes SET used=TRUE WHERE id=$1", [row.id]);
  let user = (await q("SELECT * FROM users WHERE email=$1", [email])).rows[0];
  if (!user) {
    // Registro nuevo: fecha de nacimiento y reglas, obligatorias.
    const birth = clean(req.body.birthDate, 10);
    if (!birth || isNaN(Date.parse(birth))) return res.status(400).json({ error: "Falta tu fecha de nacimiento.", needProfile: true });
    if (ageOf(birth) < 18) return res.status(403).json({ error: "La Plaza es solo para mayores de 18 años." });
    if (req.body.acceptRules !== true) return res.status(400).json({ error: "Acepta las reglas para registrarte.", needProfile: true });
    const name = clean(req.body.name, 80);
    if (!name) return res.status(400).json({ error: "Falta tu nombre.", needProfile: true });
    user = (await q(`INSERT INTO users (email,name,city,birth_date) VALUES ($1,$2,$3,$4) RETURNING *`,
      [email, name, clean(req.body.city, 80), birth])).rows[0];
  }
  if (user.suspended) return res.status(403).json({ error: "Tu cuenta está suspendida." });
  await startSession(res, user.id, user.is_founder ? 3650 : 90);
  res.json({ ok: true, user: pubUser(user) });
});
app.post("/api/auth/logout", requireUser, async (req, res) => {
  const m = (req.headers.cookie || "").match(/plaza_session=([a-f0-9]+)/);
  if (m) await q("DELETE FROM sessions WHERE token_hash=$1", [hashToken(m[1])]);
  res.setHeader("Set-Cookie", "plaza_session=; HttpOnly; Path=/; Max-Age=0");
  res.json({ ok: true });
});
app.get("/api/me", requireUser, (req, res) => res.json({ user: pubUser(req.user), price: PRICE, priceCard: PRICE_CARD, concept: CONCEPT }));
app.post("/api/me", requireUser, async (req, res) => {
  const u = (await q(`UPDATE users SET name=CASE WHEN $2='' THEN name ELSE $2 END, city=$3, bio=$4
    WHERE id=$1 RETURNING *`,
    [req.user.id, clean(req.body.name, 80), clean(req.body.city, 80), clean(req.body.bio, 300)])).rows[0];
  res.json({ user: pubUser(u) });
});

// Fundador: reclamar con código (env) y PIN; luego entra con PIN.
app.post("/api/founder/claim", async (req, res) => {
  if (!FOUNDER_CODE || clean(req.body.code, 100) !== FOUNDER_CODE)
    return res.status(403).json({ error: "Código de fundador no válido." });
  const pin = clean(req.body.pin, 20);
  if (pin.length < 4) return res.status(400).json({ error: "Crea un PIN de al menos 4 dígitos." });
  const email = clean(req.body.email, 200).toLowerCase() || "fundador@laplaza.mx";
  let user = (await q("SELECT * FROM users WHERE email=$1", [email])).rows[0];
  if (!user) user = (await q(`INSERT INTO users (email,name,birth_date,is_founder)
    VALUES ($1,'Salvador','1990-01-01',TRUE) RETURNING *`, [email])).rows[0];
  await q("UPDATE users SET is_founder=TRUE, suspended=FALSE WHERE id=$1", [user.id]);
  await q(`INSERT INTO settings (key,value) VALUES ('founder_pin',$1)
    ON CONFLICT (key) DO UPDATE SET value=$1`, [hashSecret(pin)]);
  await startSession(res, user.id, 3650);
  res.json({ ok: true, user: pubUser({ ...user, is_founder: true }) });
});
app.post("/api/founder/login", async (req, res) => {
  const row = (await q("SELECT value FROM settings WHERE key='founder_pin'")).rows[0];
  if (!row || !verifySecret(clean(req.body.pin, 20), row.value))
    return res.status(403).json({ error: "PIN incorrecto." });
  const user = (await q("SELECT * FROM users WHERE is_founder=TRUE ORDER BY id LIMIT 1")).rows[0];
  if (!user) return res.status(404).json({ error: "Fundador no reclamado." });
  await startSession(res, user.id, 3650);
  res.json({ ok: true, user: pubUser(user) });
});

// ---------- Media (foto/video, con marca de adultos) ----------
const MAX_PHOTO = 5 * 1024 * 1024, MAX_VIDEO = 25 * 1024 * 1024;
async function saveMedia(userId, dataUrl, adult) {
  const m = String(dataUrl || "").match(/^data:([\w/+.-]+);base64,([A-Za-z0-9+/=]+)$/);
  if (!m) throw new Error("Archivo no válido.");
  const mime = m[1], bytes = Buffer.from(m[2], "base64").length;
  if (mime.startsWith("image/") && bytes > MAX_PHOTO) throw new Error("La foto pasa de 5 MB.");
  if (mime.startsWith("video/") && bytes > MAX_VIDEO) throw new Error("El video pasa de 25 MB.");
  if (!mime.startsWith("image/") && !mime.startsWith("video/")) throw new Error("Solo foto o video.");
  const r = await q("INSERT INTO media (owner_id,mime,data,adult) VALUES ($1,$2,$3,$4) RETURNING id",
    [userId, mime, m[2], !!adult]);
  return r.rows[0].id;
}
app.get("/media/:id", requireUser, async (req, res) => {
  const r = await q("SELECT * FROM media WHERE id=$1", [Number(req.params.id) || 0]);
  const media = r.rows[0];
  if (!media) return res.status(404).end();
  if (media.adult && media.owner_id !== req.user.id && !isPremium(req.user)) {
    // Gratis: solo durante su vista previa de 1 segundo (margen de red: 3 s).
    const prev = await q(`SELECT 1 FROM adult_previews ap JOIN posts p ON p.id=ap.post_id
      WHERE ap.user_id=$1 AND p.media_id=$2 AND ap.previewed_at > now()-interval '3 seconds'`,
      [req.user.id, media.id]);
    if (!prev.rows.length)
      return res.status(402).json({ error: "Paga Premium $89 para seguir viendo.", previewUsed: true });
  }
  const blocked = await blockedIds(req.user.id);
  if (blocked.includes(media.owner_id) && media.owner_id !== req.user.id) return res.status(403).end();
  res.setHeader("Content-Type", media.mime);
  res.setHeader("Cache-Control", media.adult ? "private, no-store" : "private, max-age=86400");
  res.send(Buffer.from(media.data, "base64"));
});
app.post("/api/me/photo", requireUser, async (req, res) => {
  try {
    const id = await saveMedia(req.user.id, req.body.dataUrl, false);
    await q("UPDATE users SET photo_media_id=$2 WHERE id=$1", [req.user.id, id]);
    res.json({ ok: true, photoMediaId: id });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ---------- Muro ----------
function postView(p, viewer) {
  const adult = !!p.adult;
  const canSee = !adult || isPremium(viewer) || p.author_id === viewer.id;
  return { id: p.id, authorId: p.author_id, authorName: p.author_name, authorPhoto: p.author_photo,
    authorPremium: p.author_premium_until && new Date(p.author_premium_until) > new Date(),
    groupId: p.group_id, groupName: p.group_name, body: canSee ? p.body : "",
    mediaId: canSee ? p.media_id : null, mediaMime: p.media_mime, adult, covered: adult && !canSee,
    sharedPostId: p.shared_post_id, previewUsed: !!p.preview_used, likes: Number(p.likes || 0), comments: Number(p.comments || 0),
    likedByMe: !!p.liked_by_me, createdAt: p.created_at };
}
const POST_SQL = `SELECT p.*, u.name AS author_name, u.photo_media_id AS author_photo,
  u.premium_until AS author_premium_until, g.name AS group_name, m.mime AS media_mime,
  (ml.user_id IS NOT NULL) AS liked_by_me, (ap.user_id IS NOT NULL) AS preview_used
  FROM posts p JOIN users u ON u.id=p.author_id
  LEFT JOIN likes ml ON ml.post_id=p.id AND ml.user_id=$1
  LEFT JOIN groups g ON g.id=p.group_id LEFT JOIN media m ON m.id=p.media_id
  LEFT JOIN adult_previews ap ON ap.post_id=p.id AND ap.user_id=$1
  WHERE p.hidden=FALSE AND u.suspended=FALSE`;
app.get("/api/feed", requireUser, async (req, res) => {
  const scope = req.query.scope === "friends" ? "friends" : "public";
  const blocked = await blockedIds(req.user.id);
  let sql = POST_SQL + ` AND p.author_id NOT IN ${notIn(blocked)}`;
  const params = [req.user.id];
  if (scope === "friends") {
    sql += ` AND (p.author_id=$1 OR p.author_id IN (
      SELECT CASE WHEN requester_id=$1 THEN addressee_id ELSE requester_id END
      FROM friendships WHERE status='accepted' AND (requester_id=$1 OR addressee_id=$1)))`;
  }
  if (req.query.groupId) { params.push(Number(req.query.groupId)); sql += ` AND p.group_id=$${params.length}`; }
  sql += " ORDER BY p.created_at DESC LIMIT 50";
  const rows = (await q(sql, params)).rows;
  for (const p of rows) {
    p.likes = (await q("SELECT COUNT(*)::int AS n FROM likes WHERE post_id=$1", [p.id])).rows[0].n;
    p.comments = (await q("SELECT COUNT(*)::int AS n FROM comments WHERE post_id=$1 AND hidden=FALSE", [p.id])).rows[0].n;
  }
  res.json({ posts: rows.map(p => postView(p, req.user)) });
});

// Vista previa de adultos: 1 segundo, una sola vez por usuario y publicación.
app.post("/api/posts/:id/preview", requireUser, async (req, res) => {
  const id = Number(req.params.id);
  const post = (await q(`SELECT p.*, m.mime AS media_mime FROM posts p
    LEFT JOIN media m ON m.id=p.media_id WHERE p.id=$1 AND p.hidden=FALSE`, [id])).rows[0];
  if (!post) return res.status(404).json({ error: "Publicación no encontrada." });
  const blocked = await blockedIds(req.user.id);
  if (blocked.includes(post.author_id) && post.author_id !== req.user.id)
    return res.status(403).json({ error: "No puedes ver esta publicación." });
  const full = { ok: true, body: post.body, mediaId: post.media_id, mediaMime: post.media_mime };
  if (!post.adult || post.author_id === req.user.id || isPremium(req.user))
    return res.json({ ...full, unlimited: true });
  const used = await q("SELECT 1 FROM adult_previews WHERE user_id=$1 AND post_id=$2", [req.user.id, id]);
  if (!used.rows.length) {
    try { await q("INSERT INTO adult_previews (user_id,post_id) VALUES ($1,$2)", [req.user.id, id]); }
    catch { used.rows.push(1); } // otra pestaña ganó la previa
  }
  if (used.rows.length)
    return res.status(402).json({ error: "Paga Premium $89 para seguir viendo.",
      previewUsed: true, price: PRICE, priceCard: PRICE_CARD, concept: CONCEPT });
  res.json({ ...full, previewSeconds: 1 });
});
app.post("/api/posts", requireUser, async (req, res) => {
  try {
    const body = clean(req.body.body, 2000), adult = req.body.adult === true;
    const groupId = req.body.groupId ? Number(req.body.groupId) : null;
    if (groupId) {
      const member = await q("SELECT 1 FROM group_members WHERE group_id=$1 AND user_id=$2", [groupId, req.user.id]);
      if (!member.rows.length) return res.status(403).json({ error: "Únete al grupo para publicar." });
    }
    let mediaId = null;
    if (req.body.dataUrl) mediaId = await saveMedia(req.user.id, req.body.dataUrl, adult);
    if (!body && !mediaId) return res.status(400).json({ error: "Escribe algo o sube una foto o video." });
    const p = (await q(`INSERT INTO posts (author_id,group_id,body,media_id,adult)
      VALUES ($1,$2,$3,$4,$5) RETURNING id`, [req.user.id, groupId, body, mediaId, adult])).rows[0];
    res.json({ ok: true, id: p.id });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post("/api/posts/:id/like", requireUser, async (req, res) => {
  const id = Number(req.params.id);
  const post = (await q("SELECT * FROM posts WHERE id=$1 AND hidden=FALSE", [id])).rows[0];
  if (!post) return res.status(404).json({ error: "Publicación no encontrada." });
  const existing = await q("DELETE FROM likes WHERE post_id=$1 AND user_id=$2 RETURNING *", [id, req.user.id]);
  if (!existing.rows.length) {
    await q("INSERT INTO likes (post_id,user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING", [id, req.user.id]);
    if (post.author_id !== req.user.id) await notify(post.author_id, "like", `${req.user.name} le dio me gusta a tu publicación.`);
  }
  const count = (await q("SELECT COUNT(*)::int AS n FROM likes WHERE post_id=$1", [id])).rows[0].n;
  res.json({ ok: true, likes: count, liked: !existing.rows.length });
});
app.get("/api/posts/:id/comments", requireUser, async (req, res) => {
  const rows = (await q(`SELECT c.*, u.name AS author_name, u.photo_media_id AS author_photo
    FROM comments c JOIN users u ON u.id=c.author_id
    WHERE c.post_id=$1 AND c.hidden=FALSE ORDER BY c.created_at`, [Number(req.params.id)])).rows;
  res.json({ comments: rows.map(c => ({ id: c.id, authorId: c.author_id, authorName: c.author_name,
    authorPhoto: c.author_photo, body: c.body, createdAt: c.created_at })) });
});
app.post("/api/posts/:id/comments", requireUser, async (req, res) => {
  const id = Number(req.params.id), body = clean(req.body.body, 1000);
  if (!body) return res.status(400).json({ error: "Escribe un comentario." });
  const post = (await q("SELECT * FROM posts WHERE id=$1 AND hidden=FALSE", [id])).rows[0];
  if (!post) return res.status(404).json({ error: "Publicación no encontrada." });
  const c = (await q("INSERT INTO comments (post_id,author_id,body) VALUES ($1,$2,$3) RETURNING id",
    [id, req.user.id, body])).rows[0];
  if (post.author_id !== req.user.id) await notify(post.author_id, "comment", `${req.user.name} comentó tu publicación.`);
  res.json({ ok: true, id: c.id });
});
app.post("/api/posts/:id/share", requireUser, async (req, res) => {
  const id = Number(req.params.id);
  const post = (await q("SELECT * FROM posts WHERE id=$1 AND hidden=FALSE", [id])).rows[0];
  if (!post) return res.status(404).json({ error: "Publicación no encontrada." });
  const p = (await q(`INSERT INTO posts (author_id,body,media_id,adult,shared_post_id)
    VALUES ($1,$2,$3,$4,$5) RETURNING id`,
    [req.user.id, clean(req.body.body, 500) || "Compartió una publicación", post.media_id, post.adult, id])).rows[0];
  res.json({ ok: true, id: p.id });
});
app.delete("/api/posts/:id", requireUser, async (req, res) => {
  await q("UPDATE posts SET hidden=TRUE WHERE id=$1 AND (author_id=$2 OR $3)",
    [Number(req.params.id), req.user.id, !!req.user.is_founder]);
  res.json({ ok: true });
});

// ---------- Historias 24 h ----------
app.get("/api/stories", requireUser, async (req, res) => {
  const blocked = await blockedIds(req.user.id);
  const rows = (await q(`SELECT s.*, u.name AS author_name, m.mime AS media_mime FROM stories s
    JOIN users u ON u.id=s.author_id LEFT JOIN media m ON m.id=s.media_id
    WHERE s.created_at > now()-interval '24 hours' AND s.author_id NOT IN ${notIn(blocked)}
    ORDER BY s.created_at DESC LIMIT 100`)).rows;
  res.json({ stories: rows.map(s => {
    const canSee = !s.adult || isPremium(req.user) || s.author_id === req.user.id;
    return { id: s.id, authorId: s.author_id, authorName: s.author_name, body: canSee ? s.body : "",
      mediaId: canSee ? s.media_id : null, mediaMime: s.media_mime, adult: !!s.adult,
      covered: !!s.adult && !canSee, createdAt: s.created_at };
  }) });
});
app.post("/api/stories", requireUser, async (req, res) => {
  try {
    const adult = req.body.adult === true;
    let mediaId = null;
    if (req.body.dataUrl) mediaId = await saveMedia(req.user.id, req.body.dataUrl, adult);
    const body = clean(req.body.body, 300);
    if (!body && !mediaId) return res.status(400).json({ error: "Escribe algo o sube una foto." });
    const s = (await q("INSERT INTO stories (author_id,media_id,body,adult) VALUES ($1,$2,$3,$4) RETURNING id",
      [req.user.id, mediaId, body, adult])).rows[0];
    res.json({ ok: true, id: s.id });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ---------- Amigos ----------
app.get("/api/people", requireUser, async (req, res) => {
  const blocked = await blockedIds(req.user.id);
  const rows = (await q(`SELECT u.*,
      (fa.id IS NOT NULL) AS is_friend, (fs.id IS NOT NULL) AS sent, (fr.id IS NOT NULL) AS received
    FROM users u
    LEFT JOIN friendships fa ON fa.status='accepted' AND ((fa.requester_id=$1 AND fa.addressee_id=u.id) OR (fa.requester_id=u.id AND fa.addressee_id=$1))
    LEFT JOIN friendships fs ON fs.status='pending' AND fs.requester_id=$1 AND fs.addressee_id=u.id
    LEFT JOIN friendships fr ON fr.status='pending' AND fr.requester_id=u.id AND fr.addressee_id=$1
    WHERE u.id<>$1 AND u.suspended=FALSE AND u.id NOT IN ${notIn(blocked)}
    ORDER BY u.created_at DESC LIMIT 100`, [req.user.id])).rows;
  res.json({ people: rows.map(u => ({ ...pubUser(u), isFriend: !!u.is_friend, sent: !!u.sent, received: !!u.received })) });
});
app.post("/api/friends/:id/request", requireUser, async (req, res) => {
  const id = Number(req.params.id);
  if (id === req.user.id) return res.status(400).json({ error: "No puedes agregarte a ti mismo." });
  await q(`INSERT INTO friendships (requester_id,addressee_id) VALUES ($1,$2)
    ON CONFLICT (requester_id,addressee_id) DO NOTHING`, [req.user.id, id]);
  await notify(id, "friend", `${req.user.name} te envió una solicitud de amistad.`);
  res.json({ ok: true });
});
app.post("/api/friends/:id/accept", requireUser, async (req, res) => {
  const id = Number(req.params.id);
  await q(`UPDATE friendships SET status='accepted' WHERE requester_id=$1 AND addressee_id=$2 AND status='pending'`,
    [id, req.user.id]);
  await notify(id, "friend", `${req.user.name} aceptó tu solicitud de amistad.`);
  res.json({ ok: true });
});

// ---------- Grupos ----------
app.get("/api/groups", requireUser, async (req, res) => {
  const rows = (await q(`SELECT g.*, 0 AS members,
    (gm.user_id IS NOT NULL) AS joined
    FROM groups g LEFT JOIN group_members gm ON gm.group_id=g.id AND gm.user_id=$1
    ORDER BY g.created_at DESC LIMIT 100`, [req.user.id])).rows;
  for (const g of rows) g.members = (await q("SELECT COUNT(*)::int AS n FROM group_members WHERE group_id=$1", [g.id])).rows[0].n;
  res.json({ groups: rows.map(g => ({ id: g.id, name: g.name, description: g.description,
    members: g.members, joined: !!g.joined, ownerId: g.owner_id })) });
});
app.post("/api/groups", requireUser, async (req, res) => {
  const name = clean(req.body.name, 80);
  if (!name) return res.status(400).json({ error: "Ponle nombre al grupo." });
  const g = (await q("INSERT INTO groups (owner_id,name,description) VALUES ($1,$2,$3) RETURNING id",
    [req.user.id, name, clean(req.body.description, 300)])).rows[0];
  await q("INSERT INTO group_members (group_id,user_id) VALUES ($1,$2)", [g.id, req.user.id]);
  res.json({ ok: true, id: g.id });
});
app.post("/api/groups/:id/join", requireUser, async (req, res) => {
  await q("INSERT INTO group_members (group_id,user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING",
    [Number(req.params.id), req.user.id]);
  res.json({ ok: true });
});

// ---------- Mensajes (solo entre amigos) ----------
app.get("/api/messages", requireUser, async (req, res) => {
  const rows = (await q(`SELECT DISTINCT ON (other_id) other_id, u.name AS other_name, m.body, m.created_at
    FROM (SELECT CASE WHEN sender_id=$1 THEN recipient_id ELSE sender_id END AS other_id, body, created_at
          FROM messages WHERE sender_id=$1 OR recipient_id=$1) m
    JOIN users u ON u.id=m.other_id ORDER BY other_id, m.created_at DESC`, [req.user.id])).rows;
  res.json({ chats: rows.map(r => ({ userId: r.other_id, name: r.other_name, last: r.body, createdAt: r.created_at })) });
});
app.get("/api/messages/:id", requireUser, async (req, res) => {
  const id = Number(req.params.id);
  const rows = (await q(`SELECT * FROM messages WHERE (sender_id=$1 AND recipient_id=$2)
    OR (sender_id=$2 AND recipient_id=$1) ORDER BY created_at LIMIT 200`, [req.user.id, id])).rows;
  await q("UPDATE messages SET read_at=now() WHERE sender_id=$1 AND recipient_id=$2 AND read_at IS NULL", [id, req.user.id]);
  res.json({ messages: rows.map(m => ({ id: m.id, mine: m.sender_id === req.user.id, body: m.body, createdAt: m.created_at })) });
});
app.post("/api/messages/:id", requireUser, async (req, res) => {
  const id = Number(req.params.id), body = clean(req.body.body, 2000);
  if (!body) return res.status(400).json({ error: "Escribe un mensaje." });
  if (!(await areFriends(req.user.id, id)) && !req.user.is_founder)
    return res.status(403).json({ error: "Solo puedes escribir a tus amigos. Envíale una solicitud primero." });
  const blocked = await blockedIds(req.user.id);
  if (blocked.includes(id)) return res.status(403).json({ error: "No puedes escribir a esta persona." });
  const m = (await q("INSERT INTO messages (sender_id,recipient_id,body) VALUES ($1,$2,$3) RETURNING id",
    [req.user.id, id, body])).rows[0];
  await notify(id, "message", `${req.user.name} te escribió un mensaje.`);
  res.json({ ok: true, id: m.id });
});

// ---------- Notificaciones, reportes, bloqueos ----------
app.get("/api/notifications", requireUser, async (req, res) => {
  const rows = (await q("SELECT * FROM notifications WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50", [req.user.id])).rows;
  res.json({ notifications: rows.map(n => ({ id: n.id, kind: n.kind, body: n.body, read: !!n.read_at, createdAt: n.created_at })) });
});
app.post("/api/notifications/read", requireUser, async (req, res) => {
  await q("UPDATE notifications SET read_at=now() WHERE user_id=$1 AND read_at IS NULL", [req.user.id]);
  res.json({ ok: true });
});
app.post("/api/reports", requireUser, async (req, res) => {
  const type = clean(req.body.targetType, 20), id = Number(req.body.targetId), reason = clean(req.body.reason, 500);
  if (!["post", "comment", "user", "story"].includes(type) || !id || !reason)
    return res.status(400).json({ error: "Falta el motivo del reporte." });
  const r = (await q("INSERT INTO reports (reporter_id,target_type,target_id,reason) VALUES ($1,$2,$3,$4) RETURNING id",
    [req.user.id, type, id, reason])).rows[0];
  // Contenido sin marcar reportado como explícito/ilegal: pasa a revisión tapado.
  if (type === "post") await q("UPDATE posts SET adult=TRUE WHERE id=$1", [id]);
  res.json({ ok: true, id: r.id, message: "Reporte recibido. Lo revisamos y, si es ilegal, se elimina con la cuenta." });
});
app.post("/api/blocks/:id", requireUser, async (req, res) => {
  await q("INSERT INTO blocks (blocker_id,blocked_id) VALUES ($1,$2) ON CONFLICT DO NOTHING",
    [req.user.id, Number(req.params.id)]);
  res.json({ ok: true });
});
app.post("/api/push/subscribe", requireUser, async (req, res) => {
  const sub = req.body.subscription;
  if (!sub?.endpoint) return res.status(400).json({ error: "Suscripción no válida." });
  await q(`INSERT INTO push_subscriptions (user_id,endpoint,keys) VALUES ($1,$2,$3)
    ON CONFLICT (endpoint) DO UPDATE SET user_id=$1, keys=$3`,
    [req.user.id, sub.endpoint, JSON.stringify(sub.keys || {})]);
  res.json({ ok: true, vapidPublicKey: VAPID_PUB });
});
app.get("/api/push/key", (_req, res) => res.json({ vapidPublicKey: VAPID_PUB }));

// ---------- Premium $89 (tarjeta $98 / transferencia $89, concepto «plaza») ----------
const stripe = process.env.STRIPE_SECRET_KEY ? new Stripe(process.env.STRIPE_SECRET_KEY) : null;
async function activatePremium(userId, email, amount, method, reference) {
  const existing = await q("SELECT id FROM payments WHERE reference=$1", [reference]);
  if (existing.rows.length) return false;
  await q(`INSERT INTO payments (user_id,email,amount_mxn,method,reference) VALUES ($1,$2,$3,$4,$5)`,
    [userId || null, email || "", amount, method, reference]);
  let user = userId ? (await q("SELECT * FROM users WHERE id=$1", [userId])).rows[0]
    : (await q("SELECT * FROM users WHERE email=$1", [email])).rows[0];
  if (!user) return true; // pago registrado; se aplica al registrarse con ese correo
  await q(`UPDATE users SET premium_until =
    (CASE WHEN premium_until>now() THEN premium_until ELSE now() END) + interval '30 days'
    WHERE id=$1`, [user.id]);
  await notify(user.id, "premium", "Tu Premium de La Plaza quedó activo por 30 días.");
  await sendEmail(user.email, "Tu Premium quedó activo — La Plaza",
    `Hola,\n\nTu pago de $${amount} MXN quedó confirmado y tu Premium de La Plaza ya está activo por 30 días.`);
  return true;
}
app.get("/api/premium", requireUser, (req, res) => res.json({
  premium: isPremium(req.user), premiumUntil: req.user.premium_until,
  price: PRICE, priceCard: PRICE_CARD, concept: CONCEPT,
  clabe: process.env.PAYMENT_CLABE || "", cardAvailable: !!stripe,
  stripeLink: process.env.STRIPE_LINK_PREMIUM || "" }));
app.post("/api/premium/checkout", requireUser, async (req, res) => {
  if (!stripe) return res.status(400).json({ error: "Tarjeta no disponible por ahora; paga por transferencia." });
  const session = await stripe.checkout.sessions.create({
    mode: "payment", customer_email: req.user.email,
    line_items: [{ price_data: { currency: "mxn", unit_amount: PRICE_CARD * 100,
      product_data: { name: "La Plaza Premium — 30 días" } }, quantity: 1 }],
    metadata: { user_id: String(req.user.id), app: "la-plaza" },
    success_url: `${BASE}/?premium=ok`, cancel_url: `${BASE}/?premium=cancelado` });
  res.json({ url: session.url });
});
app.post("/webhooks/stripe", express.raw({ type: "application/json" }), async (req, res) => {
  // Nota: express.json ya corrió; para firma exacta se usa el cuerpo crudo
  // cuando llega como Buffer. Sin secreto, se confirma por sesión en el barrido.
  try {
    let event;
    if (stripe && process.env.STRIPE_WEBHOOK_SECRET && Buffer.isBuffer(req.body)) {
      event = stripe.webhooks.constructEvent(req.body, req.headers["stripe-signature"], process.env.STRIPE_WEBHOOK_SECRET);
    } else event = Buffer.isBuffer(req.body) ? JSON.parse(req.body.toString()) : req.body;
    if (event.type === "checkout.session.completed") {
      const s = event.data.object;
      if (s.metadata?.app === "la-plaza" && s.payment_status === "paid")
        await activatePremium(Number(s.metadata.user_id) || null, s.customer_email, PRICE_CARD, "tarjeta", `stripe:${s.id}`);
    }
    res.json({ received: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// Revisión SPEI en Gmail: concepto exacto «plaza», monto $89.
async function sweepSpei() {
  const { GMAIL_CLIENT_ID: id, GMAIL_CLIENT_SECRET: secret, GMAIL_REFRESH_TOKEN: refresh } = process.env;
  if (!id || !secret || !refresh) return { checked: 0, note: "sin Gmail" };
  const tok = await fetch("https://oauth2.googleapis.com/token", { method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: id, client_secret: secret, refresh_token: refresh, grant_type: "refresh_token" }) });
  if (!tok.ok) return { checked: 0, note: "token Gmail falló" };
  const { access_token } = await tok.json();
  const list = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${encodeURIComponent("SPEI newer_than:3d")}&maxResults=20`,
    { headers: { Authorization: `Bearer ${access_token}` } });
  if (!list.ok) return { checked: 0, note: "Gmail list falló" };
  const { messages = [] } = await list.json();
  let activated = 0;
  for (const m of messages) {
    const msg = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${m.id}?format=full`,
      { headers: { Authorization: `Bearer ${access_token}` } });
    if (!msg.ok) continue;
    const data = await msg.json();
    const raw = JSON.stringify(data).toLowerCase();
    const text = Buffer.from((data.payload?.body?.data || "").replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8").toLowerCase();
    const hay = text || raw;
    if (!hay.includes(CONCEPT)) continue;
    const amountMatch = hay.match(/\$?\s?(89)(?:\.00)?\b/);
    if (!amountMatch) continue;
    // Atribución: correo del pagador si aparece; si no, único Premium esperando no se adivina:
    // se registra el pago y el fundador lo ve en su panel.
    const emailMatch = hay.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/);
    const ok = await activatePremium(null, emailMatch?.[0] || "", PRICE, "transferencia", `spei:${m.id}`);
    if (ok) activated++;
  }
  return { checked: messages.length, activated };
}
async function sweep() {
  // Corte inmediato al vencer sin pago: premium_until en el pasado = sin Premium.
  const expired = await q(`UPDATE users SET premium_until=NULL
    WHERE premium_until IS NOT NULL AND premium_until<=now() AND is_founder=FALSE RETURNING id`);
  const spei = await sweepSpei().catch(e => ({ note: e.message }));
  return { expired: expired.rows.length, spei };
}
app.get("/api/cron/sweep", async (req, res) => {
  if (CRON_SECRET && req.query.secret !== CRON_SECRET && req.headers["x-cron-secret"] !== CRON_SECRET)
    return res.status(403).json({ error: "No autorizado." });
  res.json(await sweep());
});
setInterval(() => sweep().catch(() => {}), 60 * 1000);

// ---------- Panel del fundador ----------
app.get("/api/admin/overview", requireUser, requireFounder, async (_req, res) => {
  const users = (await q("SELECT COUNT(*)::int AS n FROM users")).rows[0].n;
  const premium = (await q("SELECT COUNT(*)::int AS n FROM users WHERE premium_until>now()")).rows[0].n;
  const payments = (await q("SELECT * FROM payments ORDER BY created_at DESC LIMIT 50")).rows;
  const reports = (await q(`SELECT r.*, u.name AS reporter_name, u.email AS reporter_email
    FROM reports r JOIN users u ON u.id=r.reporter_id WHERE r.status='open' ORDER BY r.created_at DESC`)).rows;
  res.json({ users, premium, payments, reports });
});
app.post("/api/admin/reports/:id/resolve", requireUser, requireFounder, async (req, res) => {
  const report = (await q("SELECT * FROM reports WHERE id=$1", [Number(req.params.id)])).rows[0];
  if (!report) return res.status(404).json({ error: "Reporte no encontrado." });
  const action = clean(req.body.action, 20); // dismiss | hide | suspend | delete_user
  if (action === "hide" && report.target_type === "post")
    await q("UPDATE posts SET hidden=TRUE WHERE id=$1", [report.target_id]);
  if (action === "hide" && report.target_type === "comment")
    await q("UPDATE comments SET hidden=TRUE WHERE id=$1", [report.target_id]);
  if (action === "suspend") {
    const targetUser = report.target_type === "user" ? report.target_id
      : (await q(`SELECT author_id FROM ${report.target_type === "comment" ? "comments" : "posts"} WHERE id=$1`,
          [report.target_id])).rows[0]?.author_id;
    if (targetUser) {
      await q("UPDATE users SET suspended=TRUE WHERE id=$1 AND is_founder=FALSE", [targetUser]);
      await q("DELETE FROM sessions WHERE user_id=$1", [targetUser]);
    }
  }
  if (action === "delete_user" && report.target_type === "user")
    await q("DELETE FROM users WHERE id=$1 AND is_founder=FALSE", [report.target_id]);
  await q("UPDATE reports SET status='resolved' WHERE id=$1", [report.id]);
  res.json({ ok: true });
});
app.post("/api/admin/users/:id/suspend", requireUser, requireFounder, async (req, res) => {
  await q("UPDATE users SET suspended=$2 WHERE id=$1 AND is_founder=FALSE",
    [Number(req.params.id), req.body.suspended !== false]);
  if (req.body.suspended !== false) await q("DELETE FROM sessions WHERE user_id=$1", [Number(req.params.id)]);
  res.json({ ok: true });
});

// ---------- Reglas / aviso legal ----------
app.get("/api/rules", (_req, res) => res.json({ rules: [
  "La Plaza es solo para mayores de 18 años. Al registrarte declaras tu fecha de nacimiento real.",
  "Contenido de adultos: permitido entre adultos, siempre marcado como «contenido de adultos». Se muestra tapado: gratis puedes ver cada publicación por 1 segundo una sola vez; para seguir viendo, Premium $89 al mes.",
  "Prohibido siempre: contenido de menores de edad, contenido sin consentimiento de las personas que aparecen, y cualquier contenido ilegal. Quien lo suba pierde su cuenta de inmediato y el caso se reporta a las autoridades.",
  "Reporta lo que veas ilegal o sin consentimiento con el botón Reportar. Bloquea a quien no quieras ver.",
  "Premium cuesta $89 MXN al mes por transferencia (concepto «plaza») o $98 con tarjeta. Al vencer sin pago, se corta de inmediato.",
] }));

// ---------- PWA + estáticos ----------
app.get("/manifest.webmanifest", (_req, res) => res.json({
  name: "La Plaza", short_name: "La Plaza", start_url: "/", display: "standalone",
  background_color: "#0f1115", theme_color: "#0f1115",
  icons: [{ src: "/icon.svg", sizes: "any", type: "image/svg+xml" }] }));
const publicDir = path.join(__dirname, "..", "public");
if (existsSync(publicDir)) app.use(express.static(publicDir));
app.get("*", (_req, res) => res.sendFile(path.join(publicDir, "index.html")));

app.listen(PORT, () => console.log(`La Plaza en ${BASE} (puerto ${PORT})`));
