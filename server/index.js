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
const PRICE = 89;          // Premium normal $89 MXN/mes (transferencia)
const PRICE_CARD = 98;     // tarjeta: comisión incluida, neto $89
const PRICE_PROMO = 69;    // primeros 3 meses pagados: $69 transferencia
const PRICE_PROMO_CARD = 76; // tarjeta promo: comisión incluida, neto $69
const PROMO_MONTHS = 3;
const TRIAL_DAYS = 2;      // 2 días gratis al registrarse, una sola vez
const priceFor = (u) => (u && (u.premium_payments || 0) >= PROMO_MONTHS)
  ? { price: PRICE, priceCard: PRICE_CARD, promo: false }
  : { price: PRICE_PROMO, priceCard: PRICE_PROMO_CARD, promo: true };
const PRICE_TEXT = "$69 al mes los primeros 3 meses, después $89";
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
const isPremium = (u) => !!(u && (u.is_founder || (u.premium_until && new Date(u.premium_until) > new Date())));
const COMMISSION = 0.15; // Salvador se queda 15%; la creadora recibe 85%.
const splitMoney = (gross) => { const commission = Math.round(gross * COMMISSION); return { commission, net: gross - commission }; };
const creatorCode = () => Array.from({length:4},()=>"ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[randomInt(32)]).join("");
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
app.use(express.json({ limit: "150mb" })); // video de 100 MB en base64 + margen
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
    user = (await q(`INSERT INTO users (email,name,city,birth_date,trial_started_at,premium_until)
      VALUES ($1,$2,$3,$4,now(),now()+interval '2 days') RETURNING *`,
      [email, name, clean(req.body.city, 80), birth])).rows[0];
    await notify(user.id, "premium", "Tienes 2 días gratis de Premium. Al terminar, $69 al mes los primeros 3 meses, después $89.");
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
app.get("/api/me", requireUser, (req, res) => res.json({ user: pubUser(req.user),
  ...priceFor(req.user), priceLater: PRICE, priceText: PRICE_TEXT, trialDays: TRIAL_DAYS, concept: CONCEPT }));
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
// La foto se comprime sola en el teléfono (1600 px, JPEG 0.85); el tope del
// servidor es solo red de seguridad para fotos que no se pudieron comprimir.
const MAX_PHOTO = 25 * 1024 * 1024, MAX_VIDEO = 100 * 1024 * 1024;
async function saveMedia(userId, dataUrl, adult, priv = false) {
  const m = String(dataUrl || "").match(/^data:([\w/+.-]+);base64,([A-Za-z0-9+/=]+)$/);
  if (!m) throw new Error("Archivo no válido.");
  const mime = m[1], bytes = Buffer.from(m[2], "base64").length;
  if (mime.startsWith("image/") && bytes > MAX_PHOTO) throw new Error("La foto es demasiado pesada. Prueba con otra foto.");
  if (mime.startsWith("video/") && bytes > MAX_VIDEO) throw new Error("El video pasa de 100 MB. Elige uno más corto o de menor calidad.");
  if (!mime.startsWith("image/") && !mime.startsWith("video/")) throw new Error("Solo foto o video.");
  const r = await q("INSERT INTO media (owner_id,mime,data,adult,private) VALUES ($1,$2,$3,$4,$5) RETURNING id",
    [userId, mime, m[2], !!adult, !!priv]);
  return r.rows[0].id;
}
app.get("/media/:id", requireUser, async (req, res) => {
  const r = await q("SELECT * FROM media WHERE id=$1", [Number(req.params.id) || 0]);
  const media = r.rows[0];
  if (!media) return res.status(404).end();
  if (media.private && media.owner_id !== req.user.id && !req.user.is_founder)
    return res.status(403).end(); // identificación/selfie: solo creadora y fundador
  if (media.adult && media.owner_id !== req.user.id && !req.user.is_founder) {
    const sub = await q(`SELECT 1 FROM creator_subscriptions WHERE creator_id=$1 AND subscriber_id=$2 AND expires_at>now()`,
      [media.owner_id, req.user.id]);
    const unlock = await q(`SELECT 1 FROM message_unlocks mu JOIN messages mm ON mm.id=mu.message_id
      WHERE mm.media_id=$1 AND mu.user_id=$2`, [media.id, req.user.id]);
    const creatorPost = await q("SELECT 1 FROM posts WHERE media_id=$1 AND creator_id IS NOT NULL", [media.id]);
    const ppv = await q("SELECT 1 FROM messages WHERE media_id=$1 AND price_mxn IS NOT NULL", [media.id]);
    if ((creatorPost.rows.length && sub.rows.length) || (ppv.rows.length && unlock.rows.length)) {
      // acceso pagado a la creadora: sigue
    } else if (creatorPost.rows.length || ppv.rows.length || !isPremium(req.user)) {
    // Gratis: solo durante su vista previa de 1 segundo (margen de red: 3 s).
    const prev = await q(`SELECT 1 FROM adult_previews ap JOIN posts p ON p.id=ap.post_id
      WHERE ap.user_id=$1 AND p.media_id=$2 AND ap.previewed_at > now()-interval '3 seconds'`,
      [req.user.id, media.id]);
    if (!prev.rows.length) {
      const dp = await q(`SELECT 1 FROM dating_previews WHERE user_id=$1 AND media_id=$2
        AND previewed_at > now()-interval '3 seconds'`, [req.user.id, media.id]);
      if (dp.rows.length) prev.rows.push(1);
    }
    if (!prev.rows.length)
      return res.status(402).json({ error: "Suscríbete a la creadora para seguir viendo.", previewUsed: true });
    }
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
  const canSee = !adult || p.author_id === viewer.id || viewer.is_founder ||
    (p.creator_id ? !!p.subscribed : isPremium(viewer));
  return { id: p.id, authorId: p.author_id, authorName: p.author_name, authorPhoto: p.author_photo,
    authorPremium: p.author_premium_until && new Date(p.author_premium_until) > new Date(),
    groupId: p.group_id, groupName: p.group_name, body: canSee ? p.body : "",
    mediaId: canSee ? p.media_id : null, mediaMime: p.media_mime, adult, covered: adult && !canSee,
    sharedPostId: p.shared_post_id, creatorId: p.creator_id || null, creatorCode: p.creator_code || null, creatorPrice: p.creator_price || null, subscribed: !!p.subscribed, previewUsed: !!p.preview_used, likes: Number(p.likes || 0), comments: Number(p.comments || 0),
    likedByMe: !!p.liked_by_me, createdAt: p.created_at };
}
const POST_SQL = `SELECT p.*, u.name AS author_name, u.photo_media_id AS author_photo,
  u.premium_until AS author_premium_until, g.name AS group_name, m.mime AS media_mime, cr.code AS creator_code, cr.price_mxn AS creator_price, (cs.id IS NOT NULL) AS subscribed,
  (ml.user_id IS NOT NULL) AS liked_by_me, (ap.user_id IS NOT NULL) AS preview_used
  FROM posts p JOIN users u ON u.id=p.author_id
  LEFT JOIN likes ml ON ml.post_id=p.id AND ml.user_id=$1
  LEFT JOIN groups g ON g.id=p.group_id LEFT JOIN media m ON m.id=p.media_id
  LEFT JOIN adult_previews ap ON ap.post_id=p.id AND ap.user_id=$1
  LEFT JOIN creators cr ON cr.user_id=p.creator_id
  LEFT JOIN creator_subscriptions cs ON cs.creator_id=p.creator_id AND cs.subscriber_id=$1 AND cs.expires_at>now()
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
  let creator = null, subscribed = false;
  if (post.creator_id) {
    creator = (await q("SELECT * FROM creators WHERE user_id=$1", [post.creator_id])).rows[0];
    subscribed = (await q(`SELECT 1 FROM creator_subscriptions WHERE creator_id=$1 AND subscriber_id=$2 AND expires_at>now()`,
      [post.creator_id, req.user.id])).rows.length > 0;
  }
  if (!post.adult || post.author_id === req.user.id || req.user.is_founder || subscribed ||
      (!post.creator_id && isPremium(req.user)))
    return res.json({ ...full, unlimited: true });
  const used = await q("SELECT 1 FROM adult_previews WHERE user_id=$1 AND post_id=$2", [req.user.id, id]);
  if (!used.rows.length) {
    try { await q("INSERT INTO adult_previews (user_id,post_id) VALUES ($1,$2)", [req.user.id, id]); }
    catch { used.rows.push(1); } // otra pestaña ganó la previa
  }
  if (used.rows.length)
    return res.status(402).json(post.creator_id
      ? { error: `Suscríbete por $${creator?.price_mxn} al mes para seguir viendo.`, previewUsed: true,
          creatorId: post.creator_id, creatorPrice: creator?.price_mxn }
      : { error: "Paga Premium ($69 los primeros 3 meses, después $89) para seguir viendo.", previewUsed: true,
          price: priceFor(req.user).price, priceCard: priceFor(req.user).priceCard, priceLater: PRICE, concept: CONCEPT });
  res.json({ ...full, previewSeconds: 1 });
});
app.post("/api/posts", requireUser, async (req, res) => {
  try {
    const body = clean(req.body.body, 2000);
    const creatorOnly = req.body.creatorOnly === true;
    const adult = creatorOnly || req.body.adult === true;
    if (creatorOnly) {
      const cr = (await q("SELECT * FROM creators WHERE user_id=$1", [req.user.id])).rows[0];
      if (!cr || cr.verification_status !== "approved")
        return res.status(403).json({ error: "Verifica tu mayoría de edad como creadora antes de publicar contenido de adultos para suscriptores." });
    }
    const groupId = req.body.groupId ? Number(req.body.groupId) : null;
    if (groupId) {
      const member = await q("SELECT 1 FROM group_members WHERE group_id=$1 AND user_id=$2", [groupId, req.user.id]);
      if (!member.rows.length) return res.status(403).json({ error: "Únete al grupo para publicar." });
    }
    let mediaId = null;
    if (req.body.dataUrl) mediaId = await saveMedia(req.user.id, req.body.dataUrl, adult);
    if (!body && !mediaId) return res.status(400).json({ error: "Escribe algo o sube una foto o video." });
    const p = (await q(`INSERT INTO posts (author_id,group_id,body,media_id,adult,creator_id)
      VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [req.user.id, groupId, body, mediaId, adult, creatorOnly ? req.user.id : null])).rows[0];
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
  const rows = (await q(`SELECT m.*, md.mime AS media_mime,
      (mu.user_id IS NOT NULL) AS unlocked
    FROM messages m LEFT JOIN media md ON md.id=m.media_id
    LEFT JOIN message_unlocks mu ON mu.message_id=m.id AND mu.user_id=$1
    WHERE (m.sender_id=$1 AND m.recipient_id=$2)
    OR (m.sender_id=$2 AND m.recipient_id=$1) ORDER BY m.created_at LIMIT 200`, [req.user.id, id])).rows;
  await q("UPDATE messages SET read_at=now() WHERE sender_id=$1 AND recipient_id=$2 AND read_at IS NULL", [id, req.user.id]);
  res.json({ messages: rows.map(m => {
    const mine = m.sender_id === req.user.id;
    const locked = !!m.price_mxn && !mine && !m.unlocked && !req.user.is_founder;
    return { id: m.id, mine, body: m.body, createdAt: m.created_at, price: m.price_mxn,
      locked, mediaId: locked ? null : m.media_id, mediaMime: m.media_mime };
  }) });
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

// ---------- Creadoras (comisión 15% Salvador / 85% creadora) ----------
const creatorView = (c, extra = {}) => ({ userId: c.user_id, name: c.name, city: c.city,
  photoMediaId: c.photo_media_id, code: c.code, price: c.price_mxn, bio: c.bio || c.user_bio || "",
  verified: c.verification_status === "approved", status: c.verification_status, ...extra });
async function creatorBalance(creatorId) {
  const earned = (await q("SELECT COALESCE(SUM(net_mxn),0)::int AS n FROM creator_payments WHERE creator_id=$1", [creatorId])).rows[0].n;
  const paid = (await q("SELECT COALESCE(SUM(amount_mxn),0)::int AS n FROM creator_payout_requests WHERE creator_id=$1 AND status='paid'", [creatorId])).rows[0].n;
  const pending = (await q("SELECT COALESCE(SUM(amount_mxn),0)::int AS n FROM creator_payout_requests WHERE creator_id=$1 AND status='pending'", [creatorId])).rows[0].n;
  return { earned, paid, pending, available: earned - paid - pending };
}
async function makeIntent(creator, payerId, kind, amount, messageId = null) {
  for (let i = 0; i < 10; i++) {
    const concept = `plaza${creator.code}${creatorCode()}`.toLowerCase();
    try {
      const r = await q(`INSERT INTO creator_payment_intents (creator_id,payer_id,kind,message_id,amount_mxn,concept)
        VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`, [creator.user_id, payerId, kind, messageId, amount, concept]);
      return r.rows[0];
    } catch { /* concepto repetido: reintenta */ }
  }
  throw new Error("No se pudo generar el concepto de pago.");
}
async function confirmCreatorIntent(intent, reference) {
  if (intent.status === "paid") return false;
  const { commission, net } = splitMoney(intent.amount_mxn);
  const inserted = await q(`INSERT INTO creator_payments (creator_id,payer_id,kind,gross_mxn,commission_mxn,net_mxn,reference)
    VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (reference) DO NOTHING RETURNING id`,
    [intent.creator_id, intent.payer_id, intent.kind, intent.amount_mxn, commission, net, reference]);
  if (!inserted.rows.length) return false;
  await q("UPDATE creator_payment_intents SET status='paid', paid_at=now() WHERE id=$1", [intent.id]);
  if (intent.kind === "subscription") {
    await q(`INSERT INTO creator_subscriptions (creator_id,subscriber_id,expires_at)
      VALUES ($1,$2,now()+interval '30 days')
      ON CONFLICT (creator_id,subscriber_id) DO UPDATE SET expires_at =
        (CASE WHEN creator_subscriptions.expires_at>now() THEN creator_subscriptions.expires_at ELSE now() END) + interval '30 days'`,
      [intent.creator_id, intent.payer_id]);
    await notify(intent.payer_id, "creator", "Tu suscripción quedó activa por 30 días.");
  }
  if (intent.kind === "ppv" && intent.message_id) {
    await q("INSERT INTO message_unlocks (message_id,user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING",
      [intent.message_id, intent.payer_id]);
    await notify(intent.payer_id, "creator", "Tu mensaje pagado quedó desbloqueado.");
  }
  await notify(intent.creator_id, "creator", `Nuevo pago de $${intent.amount_mxn}: tu parte es $${net} (85%).`);
  return true;
}
app.get("/api/creators", requireUser, async (req, res) => {
  const blocked = await blockedIds(req.user.id);
  const rows = (await q(`SELECT c.*, u.name, u.city, u.bio AS user_bio, u.photo_media_id,
      (cs.id IS NOT NULL) AS subscribed, cs.expires_at AS sub_until
    FROM creators c JOIN users u ON u.id=c.user_id
    LEFT JOIN creator_subscriptions cs ON cs.creator_id=c.user_id AND cs.subscriber_id=$1 AND cs.expires_at>now()
    WHERE c.verification_status='approved' AND u.suspended=FALSE AND c.user_id NOT IN ${notIn(blocked)}
    ORDER BY c.created_at DESC LIMIT 100`, [req.user.id])).rows;
  for (const c of rows)
    c.subscribers = (await q("SELECT COUNT(*)::int AS n FROM creator_subscriptions WHERE creator_id=$1 AND expires_at>now()", [c.user_id])).rows[0].n;
  res.json({ creators: rows.map(c => creatorView(c, { subscribed: !!c.subscribed, subUntil: c.sub_until, subscribers: c.subscribers })),
    commissionPercent: 15, creatorPercent: 85 });
});
app.get("/api/creators/me", requireUser, async (req, res) => {
  const c = (await q(`SELECT c.*, u.name, u.city, u.bio AS user_bio, u.photo_media_id
    FROM creators c JOIN users u ON u.id=c.user_id WHERE c.user_id=$1`, [req.user.id])).rows[0];
  if (!c) return res.json({ creator: null });
  const balance = await creatorBalance(req.user.id);
  const subscribers = (await q(`SELECT u.id, u.name, cs.expires_at FROM creator_subscriptions cs
    JOIN users u ON u.id=cs.subscriber_id WHERE cs.creator_id=$1 AND cs.expires_at>now()
    ORDER BY cs.expires_at DESC`, [req.user.id])).rows;
  const payments = (await q("SELECT * FROM creator_payments WHERE creator_id=$1 ORDER BY created_at DESC LIMIT 50", [req.user.id])).rows;
  const payouts = (await q("SELECT * FROM creator_payout_requests WHERE creator_id=$1 ORDER BY created_at DESC LIMIT 20", [req.user.id])).rows;
  res.json({ creator: creatorView(c, { clabe: c.clabe }), balance, subscribers, payments, payouts });
});
app.post("/api/creators/apply", requireUser, async (req, res) => {
  try {
    const birth = clean(req.body.birthDate, 10);
    if (!birth || ageOf(birth) < 18) return res.status(403).json({ error: "Solo mayores de 18 años pueden ser creadoras." });
    if (!req.body.idDataUrl || !req.body.selfieDataUrl)
      return res.status(400).json({ error: "Sube foto de tu identificación y una selfie para verificar tu mayoría de edad. Solo las ve el fundador, nunca son públicas." });
    const price = Math.max(89, Math.min(5000, Number(req.body.price) || 149));
    const idMedia = await saveMedia(req.user.id, req.body.idDataUrl, false, true);
    const selfieMedia = await saveMedia(req.user.id, req.body.selfieDataUrl, false, true);
    let c = (await q("SELECT * FROM creators WHERE user_id=$1", [req.user.id])).rows[0];
    if (!c) {
      for (let i = 0; i < 10 && !c; i++) {
        try { c = (await q(`INSERT INTO creators (user_id,code,price_mxn,bio,clabe,id_media_id,selfie_media_id)
          VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
          [req.user.id, creatorCode(), price, clean(req.body.bio, 300), clean(req.body.clabe, 18), idMedia, selfieMedia])).rows[0]; }
        catch { /* código repetido */ }
      }
    } else {
      c = (await q(`UPDATE creators SET price_mxn=$2, bio=$3, clabe=$4, id_media_id=$5, selfie_media_id=$6,
        verification_status=CASE WHEN verification_status='approved' THEN 'approved' ELSE 'pending' END
        WHERE user_id=$1 RETURNING *`,
        [req.user.id, price, clean(req.body.bio, 300), clean(req.body.clabe, 18), idMedia, selfieMedia])).rows[0];
    }
    res.json({ ok: true, status: c.verification_status, code: c.code,
      message: c.verification_status === "approved" ? "Ya estás verificada." :
        "Verificación recibida. En cuanto el fundador la apruebe podrás publicar para suscriptores." });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post("/api/creators/me", requireUser, async (req, res) => {
  const price = Math.max(89, Math.min(5000, Number(req.body.price) || 149));
  const clabe = clean(req.body.clabe, 18);
  if (clabe && !/^\d{18}$/.test(clabe)) return res.status(400).json({ error: "La CLABE debe tener 18 dígitos." });
  const c = (await q("UPDATE creators SET price_mxn=$2, bio=$3, clabe=$4 WHERE user_id=$1 RETURNING *",
    [req.user.id, price, clean(req.body.bio, 300), clabe])).rows[0];
  if (!c) return res.status(404).json({ error: "Todavía no eres creadora." });
  res.json({ ok: true, price: c.price_mxn });
});
app.post("/api/creators/:id/subscribe", requireUser, async (req, res) => {
  const creator = (await q(`SELECT c.*, u.name FROM creators c JOIN users u ON u.id=c.user_id
    WHERE c.user_id=$1 AND c.verification_status='approved' AND u.suspended=FALSE`, [Number(req.params.id)])).rows[0];
  if (!creator) return res.status(404).json({ error: "Creadora no encontrada o sin verificar." });
  if (creator.user_id === req.user.id) return res.json({ ok: true, own: true });
  const intent = await makeIntent(creator, req.user.id, "subscription", creator.price_mxn);
  res.json({ ok: true, amount: intent.amount_mxn, concept: intent.concept,
    clabe: process.env.PAYMENT_CLABE || "", creatorName: creator.name,
    message: `Transfiere $${intent.amount_mxn} a la CLABE con concepto exacto ${intent.concept}. Al detectarse, tu suscripción se activa sola por 30 días.` });
});
app.post("/api/creators/me/payout", requireUser, async (req, res) => {
  const c = (await q("SELECT * FROM creators WHERE user_id=$1", [req.user.id])).rows[0];
  if (!c) return res.status(404).json({ error: "Todavía no eres creadora." });
  const clabe = clean(req.body.clabe, 18) || c.clabe;
  if (!/^\d{18}$/.test(clabe)) return res.status(400).json({ error: "Pon tu CLABE de 18 dígitos para pagarte." });
  const balance = await creatorBalance(req.user.id);
  if (balance.available <= 0) return res.status(400).json({ error: "Todavía no tienes saldo por cobrar." });
  const r = (await q(`INSERT INTO creator_payout_requests (creator_id,amount_mxn,clabe)
    VALUES ($1,$2,$3) RETURNING *`, [req.user.id, balance.available, clabe])).rows[0];
  await q("UPDATE creators SET clabe=$2 WHERE user_id=$1", [req.user.id, clabe]);
  res.json({ ok: true, amount: r.amount_mxn, message: `Pedido tu pago de $${r.amount_mxn} (tu 85%). Salvador te lo deposita a tu CLABE.` });
});
// Mensaje pagado (PPV): la creadora manda foto tapada; se destapa pagando.
app.post("/api/creators/me/ppv", requireUser, async (req, res) => {
  try {
    const c = (await q("SELECT * FROM creators WHERE user_id=$1 AND verification_status='approved'", [req.user.id])).rows[0];
    if (!c) return res.status(403).json({ error: "Verifica tu mayoría de edad como creadora primero." });
    const recipientId = Number(req.body.recipientId), price = Math.max(20, Math.min(5000, Number(req.body.price) || 99));
    if (!recipientId || recipientId === req.user.id) return res.status(400).json({ error: "Elige a quién se lo mandas." });
    if (!req.body.dataUrl) return res.status(400).json({ error: "Sube la foto o video del mensaje pagado." });
    const mediaId = await saveMedia(req.user.id, req.body.dataUrl, true);
    const m = (await q(`INSERT INTO messages (sender_id,recipient_id,body,media_id,price_mxn,creator_id)
      VALUES ($1,$2,$3,$4,$5,$1) RETURNING id`,
      [req.user.id, recipientId, clean(req.body.body, 500) || "Mensaje pagado 🔞", mediaId, price])).rows[0];
    await notify(recipientId, "creator", `${req.user.name} te mandó un mensaje pagado de $${price}.`);
    res.json({ ok: true, id: m.id, price });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post("/api/messages/:id/unlock", requireUser, async (req, res) => {
  const m = (await q("SELECT * FROM messages WHERE id=$1 AND price_mxn IS NOT NULL", [Number(req.params.id)])).rows[0];
  if (!m || m.recipient_id !== req.user.id) return res.status(404).json({ error: "Mensaje pagado no encontrado." });
  const creator = (await q("SELECT c.*, u.name FROM creators c JOIN users u ON u.id=c.user_id WHERE c.user_id=$1", [m.creator_id])).rows[0];
  const intent = await makeIntent(creator, req.user.id, "ppv", m.price_mxn, m.id);
  res.json({ ok: true, amount: intent.amount_mxn, concept: intent.concept, clabe: process.env.PAYMENT_CLABE || "",
    message: `Transfiere $${intent.amount_mxn} con concepto exacto ${intent.concept} y el mensaje se destapa solo.` });
});

// ---------- Citas (todo el mundo, México al frente, GPS redondeado) ----------
const roundCoord = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.round(n * 100) / 100 : null; };
const distanceKm = (a, b) => {
  if (a?.lat == null || b?.lat == null) return null;
  const R = 6371, dLat = (b.lat - a.lat) * Math.PI / 180, dLng = (b.lng - a.lng) * Math.PI / 180;
  const h = Math.sin(dLat/2)**2 + Math.cos(a.lat*Math.PI/180) * Math.cos(b.lat*Math.PI/180) * Math.sin(dLng/2)**2;
  return Math.round(2 * R * Math.asin(Math.sqrt(h)));
};
const myDating = async (uid) => (await q("SELECT * FROM dating_profiles WHERE user_id=$1", [uid])).rows[0];
async function datingMatch(a, b) {
  const r = await q(`SELECT COUNT(*)::int AS n FROM dating_swipes
    WHERE action IN ('like','super') AND ((swiper_id=$1 AND target_id=$2) OR (swiper_id=$2 AND target_id=$1))`, [a, b]);
  return r.rows[0].n >= 2;
}
async function datingProfileView(p, viewer, mine) {
  const previewUsed = p.photo_media_id
    ? (await q("SELECT 1 FROM dating_previews WHERE user_id=$1 AND media_id=$2", [viewer.id, p.photo_media_id])).rows.length > 0
    : false;
  const adultCovered = !!p.photo_adult && p.user_id !== viewer.id && !isPremium(viewer);
  return { userId: p.user_id, name: p.display_name || p.name, age: ageOf(p.birth_date),
    gender: p.gender, lookingFor: p.looking_for, bio: p.bio, interests: p.interests,
    country: p.country, state: p.state, city: p.city,
    distanceKm: distanceKm(mine, p), photoMediaId: adultCovered ? null : p.photo_media_id,
    photoAdult: !!p.photo_adult, covered: adultCovered, previewUsed, previewMediaId: adultCovered ? p.photo_media_id : null,
    boosted: !!(p.boost_until && new Date(p.boost_until) > new Date()) };
}
app.get("/api/dating/me", requireUser, async (req, res) => {
  const p = await myDating(req.user.id);
  res.json({ profile: p ? await datingProfileView({ ...p, name: req.user.name, birth_date: req.user.birth_date }, req.user, p) : null,
    raw: p || null, premium: isPremium(req.user) });
});
app.post("/api/dating/me", requireUser, async (req, res) => {
  try {
    if (ageOf(req.user.birth_date) < 18) return res.status(403).json({ error: "Citas es solo para mayores de 18 años." });
    let photoId = req.body.photoMediaId || null;
    if (req.body.dataUrl) photoId = await saveMedia(req.user.id, req.body.dataUrl, req.body.photoAdult === true);
    const lat = roundCoord(req.body.lat), lng = roundCoord(req.body.lng);
    const vals = [req.user.id, clean(req.body.name, 80) || req.user.name, clean(req.body.gender, 20),
      clean(req.body.lookingFor, 20) || "todos", clean(req.body.bio, 500), photoId,
      req.body.photoAdult === true, clean(req.body.country, 60) || "México", clean(req.body.state, 60),
      clean(req.body.city, 60) || req.user.city, lat, lng, clean(req.body.interests, 300)];
    const p = (await q(`INSERT INTO dating_profiles
      (user_id,display_name,gender,looking_for,bio,photo_media_id,photo_adult,country,state,city,lat,lng,interests)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
      ON CONFLICT (user_id) DO UPDATE SET display_name=$2,gender=$3,looking_for=$4,bio=$5,
        photo_media_id=COALESCE($6,dating_profiles.photo_media_id),photo_adult=$7,country=$8,state=$9,city=$10,
        lat=COALESCE($11,dating_profiles.lat),lng=COALESCE($12,dating_profiles.lng),interests=$13,active=TRUE
      RETURNING *`, vals)).rows[0];
    res.json({ ok: true, profile: p });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.get("/api/dating/discover", requireUser, async (req, res) => {
  const mine = await myDating(req.user.id);
  if (!mine) return res.json({ needProfile: true, profiles: [] });
  const blocked = await blockedIds(req.user.id);
  const premium = isPremium(req.user);
  const passportCountry = premium ? (req.query.passportCountry || mine.passport_country || "") : "";
  const passportCity = premium ? (req.query.passportCity || mine.passport_city || "") : "";
  const rows = (await q(`SELECT d.*, u.name, u.birth_date FROM dating_profiles d
    JOIN users u ON u.id=d.user_id
    WHERE d.active=TRUE AND u.suspended=FALSE AND d.user_id<>$1 AND d.user_id NOT IN ${notIn(blocked)}
      AND d.user_id NOT IN (SELECT target_id FROM dating_swipes WHERE swiper_id=$1)
      AND (d.incognito=FALSE OR d.user_id IN (SELECT swiper_id FROM dating_swipes WHERE target_id=$1 AND action IN ('like','super')))
    ORDER BY (d.boost_until>now()) DESC, d.created_at DESC LIMIT 200`, [req.user.id])).rows;
  let list = rows.filter(p => {
    const age = ageOf(p.birth_date);
    if (age < 18) return false;
    if (mine.looking_for && mine.looking_for !== "todos" && p.gender && p.gender !== mine.looking_for) return false;
    if (req.query.gender && req.query.gender !== "todos" && p.gender !== req.query.gender) return false;
    if (req.query.minAge && age < Number(req.query.minAge)) return false;
    if (req.query.maxAge && age > Number(req.query.maxAge)) return false;
    if (passportCountry && p.country !== passportCountry) return false;
    if (passportCity && p.city.toLowerCase() !== String(passportCity).toLowerCase()) return false;
    if (!passportCountry && req.query.country && p.country !== req.query.country) return false;
    if (req.query.state && p.state !== req.query.state) return false;
    if (req.query.city && p.city.toLowerCase() !== String(req.query.city).toLowerCase()) return false;
    const dist = distanceKm(mine, p);
    if (req.query.maxKm && dist != null && dist > Number(req.query.maxKm)) return false;
    return true;
  });
  // Cercana primero (GPS), luego México al frente, luego el mundo.
  list.sort((a, b) => {
    const da = distanceKm(mine, a), db = distanceKm(mine, b);
    const boost = (b.boost_until > new Date()) - (a.boost_until > new Date());
    if (boost) return boost;
    if (da != null && db != null && da !== db) return da - db;
    if (da != null && db == null) return -1;
    if (da == null && db != null) return 1;
    const mx = (b.country === "México") - (a.country === "México");
    if (mx) return mx;
    return new Date(b.created_at) - new Date(a.created_at);
  });
  const today = (await q(`SELECT COUNT(*)::int AS n,
      COALESCE(SUM(CASE WHEN action='super' THEN 1 ELSE 0 END),0)::int AS supers
    FROM dating_swipes WHERE swiper_id=$1 AND created_at>=$2`, [req.user.id, new Date().toISOString().slice(0,10)])).rows[0];
  const profiles = [];
  for (const p of list.slice(0, 30)) profiles.push(await datingProfileView(p, req.user, mine));
  res.json({ profiles, premium, swipesToday: today.n, supersToday: today.supers,
    swipesLeft: premium ? null : Math.max(0, 15 - today.n) });
});
app.post("/api/dating/swipe", requireUser, async (req, res) => {
  const targetId = Number(req.body.targetId), action = clean(req.body.action, 10);
  if (!["like", "pass", "super"].includes(action) || !targetId)
    return res.status(400).json({ error: "Acción no válida." });
  const premium = isPremium(req.user);
  const today = (await q(`SELECT COUNT(*)::int AS n,
      COALESCE(SUM(CASE WHEN action='super' THEN 1 ELSE 0 END),0)::int AS supers
    FROM dating_swipes WHERE swiper_id=$1 AND created_at>=$2`, [req.user.id, new Date().toISOString().slice(0,10)])).rows[0];
  if (!premium && today.n >= 15)
    return res.status(402).json({ error: "Se acabaron tus 15 perfiles de hoy. Premium ($69 los primeros 3 meses, después $89): sin límite.", price: priceFor(req.user).price });
  if (!premium && action === "super" && today.supers >= 1)
    return res.status(402).json({ error: "Tu Super Like de hoy ya se usó. Premium ($69 los primeros 3 meses, después $89): más Super Likes.", price: priceFor(req.user).price });
  await q(`INSERT INTO dating_swipes (swiper_id,target_id,action) VALUES ($1,$2,$3)
    ON CONFLICT (swiper_id,target_id) DO UPDATE SET action=$3, created_at=now()`,
    [req.user.id, targetId, action]);
  let match = false;
  if (action !== "pass" && await datingMatch(req.user.id, targetId)) {
    match = true;
    await notify(targetId, "dating", `¡Match con ${req.user.name}! Ya pueden chatear en Citas.`);
    await notify(req.user.id, "dating", "¡Tienes un match nuevo en Citas!");
  } else if (action === "super") {
    await notify(targetId, "dating", "Alguien te mandó un Super Like en Citas ⭐");
  }
  res.json({ ok: true, match });
});
app.post("/api/dating/rewind", requireUser, async (req, res) => {
  if (!isPremium(req.user)) return res.status(402).json({ error: "Retroceder es Premium ($69 los primeros 3 meses, después $89).", price: priceFor(req.user).price });
  const last = (await q("SELECT * FROM dating_swipes WHERE swiper_id=$1 ORDER BY created_at DESC LIMIT 1", [req.user.id])).rows[0];
  if (last) await q("DELETE FROM dating_swipes WHERE swiper_id=$1 AND target_id=$2", [req.user.id, last.target_id]);
  res.json({ ok: true, targetId: last?.target_id || null });
});
app.get("/api/dating/likes", requireUser, async (req, res) => {
  const mine = await myDating(req.user.id);
  const rows = (await q(`SELECT d.*, u.name, u.birth_date, s.action FROM dating_swipes s
    JOIN dating_profiles d ON d.user_id=s.swiper_id JOIN users u ON u.id=d.user_id
    WHERE s.target_id=$1 AND s.action IN ('like','super') AND u.suspended=FALSE
      AND s.swiper_id NOT IN (SELECT target_id FROM dating_swipes WHERE swiper_id=$1)
    ORDER BY s.created_at DESC LIMIT 50`, [req.user.id])).rows;
  if (!isPremium(req.user))
    return res.json({ count: rows.length, premium: false,
      likes: rows.map(() => ({ blurred: true, label: "Alguien te dio like 🔒 Premium ($69 los primeros 3 meses, después $89) para ver quién" })) });
  const likes = [];
  for (const p of rows) likes.push({ ...(await datingProfileView(p, req.user, mine)), super: p.action === "super" });
  res.json({ count: rows.length, premium: true, likes });
});
app.post("/api/dating/boost", requireUser, async (req, res) => {
  if (!isPremium(req.user)) return res.status(402).json({ error: "Boost es Premium ($69 los primeros 3 meses, después $89).", price: priceFor(req.user).price });
  const month = new Date().toISOString().slice(0, 7);
  const mine = await myDating(req.user.id);
  if (!mine) return res.status(400).json({ error: "Crea tu perfil de citas primero." });
  if (mine.boost_month === month && !(mine.boost_until && new Date(mine.boost_until) > new Date()))
    return res.status(400).json({ error: "Ya usaste tu Boost gratis de este mes." });
  await q("UPDATE dating_profiles SET boost_until=now()+interval '30 minutes', boost_month=$2 WHERE user_id=$1",
    [req.user.id, month]);
  res.json({ ok: true, message: "Boost activo 30 minutos: sales primero." });
});
app.post("/api/dating/settings", requireUser, async (req, res) => {
  const premium = isPremium(req.user);
  if ((req.body.incognito || req.body.passportCountry || req.body.passportCity) && !premium)
    return res.status(402).json({ error: "Incógnito y pasaporte son Premium ($69 los primeros 3 meses, después $89).", price: priceFor(req.user).price });
  await q(`UPDATE dating_profiles SET incognito=$2, passport_country=$3, passport_city=$4 WHERE user_id=$1`,
    [req.user.id, req.body.incognito === true, clean(req.body.passportCountry, 60), clean(req.body.passportCity, 60)]);
  res.json({ ok: true });
});
app.post("/api/dating/preview/:mediaId", requireUser, async (req, res) => {
  const mediaId = Number(req.params.mediaId);
  const media = (await q("SELECT * FROM media WHERE id=$1 AND adult=TRUE", [mediaId])).rows[0];
  if (!media) return res.status(404).json({ error: "Foto no encontrada." });
  if (media.owner_id === req.user.id || isPremium(req.user))
    return res.json({ ok: true, mediaId, unlimited: true });
  const used = await q("SELECT 1 FROM dating_previews WHERE user_id=$1 AND media_id=$2", [req.user.id, mediaId]);
  if (used.rows.length)
    return res.status(402).json({ error: "Paga Premium ($69 los primeros 3 meses, después $89) para seguir viendo.", previewUsed: true, price: priceFor(req.user).price });
  await q("INSERT INTO dating_previews (user_id,media_id) VALUES ($1,$2) ON CONFLICT DO NOTHING", [req.user.id, mediaId]);
  res.json({ ok: true, mediaId, previewSeconds: 1 });
});
app.get("/api/dating/matches", requireUser, async (req, res) => {
  const mine = await myDating(req.user.id);
  const rows = (await q(`SELECT d.*, u.name, u.birth_date FROM dating_swipes s
    JOIN dating_profiles d ON d.user_id=s.target_id JOIN users u ON u.id=d.user_id
    WHERE s.swiper_id=$1 AND s.action IN ('like','super')
      AND EXISTS (SELECT 1 FROM dating_swipes s2 WHERE s2.swiper_id=s.target_id AND s2.target_id=$1 AND s2.action IN ('like','super'))
    ORDER BY s.created_at DESC`, [req.user.id])).rows;
  const matches = [];
  for (const p of rows) matches.push(await datingProfileView(p, req.user, mine));
  res.json({ matches });
});
app.get("/api/dating/chat/:id", requireUser, async (req, res) => {
  const id = Number(req.params.id);
  if (!(await datingMatch(req.user.id, id)) && !req.user.is_founder)
    return res.status(403).json({ error: "Solo pueden chatear si hay match." });
  const rows = (await q(`SELECT m.*, md.mime AS media_mime FROM dating_messages m
    LEFT JOIN media md ON md.id=m.media_id
    WHERE (m.sender_id=$1 AND m.recipient_id=$2) OR (m.sender_id=$2 AND m.recipient_id=$1)
    ORDER BY m.created_at LIMIT 200`, [req.user.id, id])).rows;
  await q("UPDATE dating_messages SET read_at=now() WHERE sender_id=$1 AND recipient_id=$2 AND read_at IS NULL", [id, req.user.id]);
  const out = [];
  for (const m of rows) {
    const mineMsg = m.sender_id === req.user.id;
    const used = m.media_id ? (await q("SELECT 1 FROM dating_previews WHERE user_id=$1 AND media_id=$2", [req.user.id, m.media_id])).rows.length > 0 : false;
    const covered = !!m.adult && !mineMsg && !isPremium(req.user);
    out.push({ id: m.id, mine: mineMsg, body: covered ? "" : m.body, adult: !!m.adult, covered,
      previewUsed: used, mediaId: covered ? null : m.media_id, previewMediaId: covered ? m.media_id : null, mediaMime: m.media_mime, createdAt: m.created_at });
  }
  res.json({ messages: out });
});
app.post("/api/dating/chat/:id", requireUser, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!(await datingMatch(req.user.id, id)) && !req.user.is_founder)
      return res.status(403).json({ error: "Solo pueden chatear si hay match." });
    const blocked = await blockedIds(req.user.id);
    if (blocked.includes(id)) return res.status(403).json({ error: "No puedes escribir a esta persona." });
    const adult = req.body.adult === true;
    let mediaId = null;
    if (req.body.dataUrl) mediaId = await saveMedia(req.user.id, req.body.dataUrl, adult);
    const body = clean(req.body.body, 2000);
    if (!body && !mediaId) return res.status(400).json({ error: "Escribe un mensaje o manda una foto." });
    const m = (await q(`INSERT INTO dating_messages (sender_id,recipient_id,body,media_id,adult)
      VALUES ($1,$2,$3,$4,$5) RETURNING id`, [req.user.id, id, body, mediaId, adult])).rows[0];
    await notify(id, "dating", `${req.user.name} te escribió en Citas.`);
    res.json({ ok: true, id: m.id });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ---------- Swingers: parejas, unicornios, chicos y cornudos (solo 18+) ----------
// Conocer gente con consentimiento de todas las partes. Nada de servicios
// sexuales pagados ni anuncios de prostitución: eso se reporta y se suspende.
const SWING_TYPES = { pareja: "Pareja", unicornio: "Chica unicornio 🦄", chico: "Chico", cornudo: "Cornudo" };
const SWING_SEEKING = ["Intercambio completo", "Intercambio suave", "Trío MHM", "Trío HMH",
  "Ver / que nos vean", "Mismo cuarto", "Cuarto separado", "Amistad primero", "Fiestas / clubs", "Solo platicar"];
const mySwing = async (uid) => (await q("SELECT * FROM swing_profiles WHERE user_id=$1", [uid])).rows[0];
async function swingMatch(a, b) {
  const r = await q(`SELECT COUNT(*)::int AS n FROM swing_swipes
    WHERE action='like' AND ((swiper_id=$1 AND target_id=$2) OR (swiper_id=$2 AND target_id=$1))`, [a, b]);
  return r.rows[0].n >= 2;
}
async function swingProfileView(p, viewer, mine) {
  const previewUsed = p.photo_media_id
    ? (await q("SELECT 1 FROM dating_previews WHERE user_id=$1 AND media_id=$2", [viewer.id, p.photo_media_id])).rows.length > 0
    : false;
  const adultCovered = !!p.photo_adult && p.user_id !== viewer.id && !isPremium(viewer);
  return { userId: p.user_id, name: p.display_name || p.name, age: ageOf(p.birth_date),
    type: p.profile_type, typeLabel: SWING_TYPES[p.profile_type] || p.profile_type,
    partnerName: p.partner_name, partnerAge: p.partner_age,
    bio: p.bio, seeking: p.seeking ? p.seeking.split("|").filter(Boolean) : [],
    limits: p.limits_text, rules: p.rules_text,
    country: p.country, state: p.state, city: p.city, distanceKm: distanceKm(mine, p),
    photoMediaId: adultCovered ? null : p.photo_media_id, photoAdult: !!p.photo_adult,
    covered: adultCovered, previewUsed, previewMediaId: adultCovered ? p.photo_media_id : null,
    boosted: !!(p.boost_until && new Date(p.boost_until) > new Date()) };
}
app.get("/api/swing/me", requireUser, async (req, res) => {
  const p = await mySwing(req.user.id);
  res.json({ profile: p ? await swingProfileView({ ...p, name: req.user.name, birth_date: req.user.birth_date }, req.user, p) : null,
    raw: p || null, premium: isPremium(req.user), types: SWING_TYPES, seekingOptions: SWING_SEEKING });
});
app.post("/api/swing/me", requireUser, async (req, res) => {
  try {
    if (ageOf(req.user.birth_date) < 18) return res.status(403).json({ error: "Swingers es solo para mayores de 18 años." });
    if (req.body.acceptConsent !== true)
      return res.status(400).json({ error: "Acepta la regla de oro: todo con consentimiento de todas las partes, solo adultos, nada de servicios pagados." });
    const type = SWING_TYPES[req.body.type] ? req.body.type : null;
    if (!type) return res.status(400).json({ error: "Elige tu tipo de perfil: pareja, chica unicornio, chico o cornudo." });
    const partnerAge = req.body.partnerAge ? Number(req.body.partnerAge) : null;
    if ((type === "pareja" || type === "cornudo") && partnerAge != null && partnerAge < 18)
      return res.status(403).json({ error: "Tu pareja también debe ser mayor de 18 años." });
    const seeking = (Array.isArray(req.body.seeking) ? req.body.seeking : [])
      .filter(s => SWING_SEEKING.includes(s)).join("|");
    let photoId = null;
    if (req.body.dataUrl) photoId = await saveMedia(req.user.id, req.body.dataUrl, req.body.photoAdult === true);
    const vals = [req.user.id, clean(req.body.name, 80) || req.user.name, type,
      clean(req.body.partnerName, 80), partnerAge, clean(req.body.bio, 500), seeking,
      clean(req.body.limits, 500), clean(req.body.rules, 500), photoId,
      req.body.photoAdult === true, clean(req.body.country, 60) || "México", clean(req.body.state, 60),
      clean(req.body.city, 60) || req.user.city, roundCoord(req.body.lat), roundCoord(req.body.lng)];
    const p = (await q(`INSERT INTO swing_profiles
      (user_id,display_name,profile_type,partner_name,partner_age,bio,seeking,limits_text,rules_text,
       photo_media_id,photo_adult,country,state,city,lat,lng)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
      ON CONFLICT (user_id) DO UPDATE SET display_name=$2,profile_type=$3,partner_name=$4,partner_age=$5,
        bio=$6,seeking=$7,limits_text=$8,rules_text=$9,
        photo_media_id=COALESCE($10,swing_profiles.photo_media_id),photo_adult=$11,country=$12,state=$13,city=$14,
        lat=COALESCE($15,swing_profiles.lat),lng=COALESCE($16,swing_profiles.lng),active=TRUE
      RETURNING *`, vals)).rows[0];
    res.json({ ok: true, profile: p });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.get("/api/swing/discover", requireUser, async (req, res) => {
  const mine = await mySwing(req.user.id);
  if (!mine) return res.json({ needProfile: true, profiles: [] });
  const premium = isPremium(req.user);
  // Gratis: filtro por tipo. Premium: filtros completos (distancia, qué buscan, país/ciudad).
  if ((req.query.maxKm || req.query.seeking || req.query.country || req.query.city) && !premium)
    return res.status(402).json({ error: "Filtros completos son Premium ($69 los primeros 3 meses, después $89).", price: priceFor(req.user).price });
  const blocked = await blockedIds(req.user.id);
  const rows = (await q(`SELECT s.*, u.name, u.birth_date FROM swing_profiles s
    JOIN users u ON u.id=s.user_id
    WHERE s.active=TRUE AND u.suspended=FALSE AND s.user_id<>$1 AND s.user_id NOT IN ${notIn(blocked)}
      AND s.user_id NOT IN (SELECT target_id FROM swing_swipes WHERE swiper_id=$1)
    ORDER BY (s.boost_until>now()) DESC, s.created_at DESC LIMIT 200`, [req.user.id])).rows;
  let list = rows.filter(p => {
    if (ageOf(p.birth_date) < 18) return false;
    if (p.partner_age != null && p.partner_age < 18) return false;
    if (req.query.type && req.query.type !== "todos" && p.profile_type !== req.query.type) return false;
    if (req.query.seeking && !p.seeking.split("|").includes(req.query.seeking)) return false;
    if (req.query.country && p.country !== req.query.country) return false;
    if (req.query.city && p.city.toLowerCase() !== String(req.query.city).toLowerCase()) return false;
    const dist = distanceKm(mine, p);
    if (req.query.maxKm && dist != null && dist > Number(req.query.maxKm)) return false;
    return true;
  });
  // Cercana primero (GPS), luego México al frente, luego el mundo.
  list.sort((a, b) => {
    const boost = (b.boost_until > new Date()) - (a.boost_until > new Date());
    if (boost) return boost;
    const da = distanceKm(mine, a), db = distanceKm(mine, b);
    if (da != null && db != null && da !== db) return da - db;
    if (da != null && db == null) return -1;
    if (da == null && db != null) return 1;
    const mx = (b.country === "México") - (a.country === "México");
    if (mx) return mx;
    return new Date(b.created_at) - new Date(a.created_at);
  });
  const today = (await q(`SELECT COUNT(*)::int AS n FROM swing_swipes
    WHERE swiper_id=$1 AND action='like' AND created_at>=$2`,
    [req.user.id, new Date().toISOString().slice(0, 10)])).rows[0];
  const profiles = [];
  for (const p of list.slice(0, 30)) profiles.push(await swingProfileView(p, req.user, mine));
  res.json({ profiles, premium, likesToday: today.n, likesLeft: premium ? null : Math.max(0, 15 - today.n) });
});
app.post("/api/swing/swipe", requireUser, async (req, res) => {
  const targetId = Number(req.body.targetId), action = clean(req.body.action, 10);
  if (!["like", "pass"].includes(action) || !targetId)
    return res.status(400).json({ error: "Acción no válida." });
  if (action === "like" && !isPremium(req.user)) {
    const today = (await q(`SELECT COUNT(*)::int AS n FROM swing_swipes
      WHERE swiper_id=$1 AND action='like' AND created_at>=$2`,
      [req.user.id, new Date().toISOString().slice(0, 10)])).rows[0];
    if (today.n >= 15)
      return res.status(402).json({ error: "Se acabaron tus 15 me gusta de hoy. Premium ($69 los primeros 3 meses, después $89): sin límite.", price: priceFor(req.user).price });
  }
  await q(`INSERT INTO swing_swipes (swiper_id,target_id,action) VALUES ($1,$2,$3)
    ON CONFLICT (swiper_id,target_id) DO UPDATE SET action=$3, created_at=now()`,
    [req.user.id, targetId, action]);
  let match = false;
  if (action === "like" && await swingMatch(req.user.id, targetId)) {
    match = true;
    await notify(targetId, "swing", `¡Match en Swingers con ${req.user.name}! Ya pueden chatear.`);
    await notify(req.user.id, "swing", "¡Tienes un match nuevo en Swingers! 🔥");
  }
  res.json({ ok: true, match });
});
app.get("/api/swing/likes", requireUser, async (req, res) => {
  const mine = await mySwing(req.user.id);
  const rows = (await q(`SELECT s.*, u.name, u.birth_date FROM swing_swipes sw
    JOIN swing_profiles s ON s.user_id=sw.swiper_id JOIN users u ON u.id=s.user_id
    WHERE sw.target_id=$1 AND sw.action='like' AND u.suspended=FALSE
      AND sw.swiper_id NOT IN (SELECT target_id FROM swing_swipes WHERE swiper_id=$1)
    ORDER BY sw.created_at DESC LIMIT 50`, [req.user.id])).rows;
  if (!isPremium(req.user))
    return res.json({ count: rows.length, premium: false,
      likes: rows.map(() => ({ blurred: true, label: "Alguien te dio like 🔒 Premium ($69 los primeros 3 meses, después $89) para ver quién" })) });
  const likes = [];
  for (const p of rows) likes.push(await swingProfileView(p, req.user, mine));
  res.json({ count: rows.length, premium: true, likes });
});
app.post("/api/swing/boost", requireUser, async (req, res) => {
  if (!isPremium(req.user)) return res.status(402).json({ error: "Boost es Premium ($69 los primeros 3 meses, después $89).", price: priceFor(req.user).price });
  const mine = await mySwing(req.user.id);
  if (!mine) return res.status(400).json({ error: "Crea tu perfil swinger primero." });
  const month = new Date().toISOString().slice(0, 7);
  if (mine.boost_month === month && !(mine.boost_until && new Date(mine.boost_until) > new Date()))
    return res.status(400).json({ error: "Ya usaste tu Boost gratis de este mes." });
  await q("UPDATE swing_profiles SET boost_until=now()+interval '30 minutes', boost_month=$2 WHERE user_id=$1",
    [req.user.id, month]);
  res.json({ ok: true, message: "Boost activo 30 minutos: sales primero en Swingers." });
});
app.get("/api/swing/matches", requireUser, async (req, res) => {
  const mine = await mySwing(req.user.id);
  const rows = (await q(`SELECT s.*, u.name, u.birth_date FROM swing_swipes sw
    JOIN swing_profiles s ON s.user_id=sw.target_id JOIN users u ON u.id=s.user_id
    WHERE sw.swiper_id=$1 AND sw.action='like'
      AND EXISTS (SELECT 1 FROM swing_swipes s2 WHERE s2.swiper_id=sw.target_id AND s2.target_id=$1 AND s2.action='like')
    ORDER BY sw.created_at DESC`, [req.user.id])).rows;
  const matches = [];
  for (const p of rows) matches.push(await swingProfileView(p, req.user, mine));
  res.json({ matches });
});
// Chat entre match: texto sin censura entre adultos. Gratis platica; Premium
// chat completo (manda fotos sin límite y ve las de adultos sin previa).
app.get("/api/swing/chat/:id", requireUser, async (req, res) => {
  const id = Number(req.params.id);
  if (!(await swingMatch(req.user.id, id)) && !req.user.is_founder)
    return res.status(403).json({ error: "Solo pueden chatear si hay match." });
  const rows = (await q(`SELECT m.*, md.mime AS media_mime FROM swing_messages m
    LEFT JOIN media md ON md.id=m.media_id
    WHERE (m.sender_id=$1 AND m.recipient_id=$2) OR (m.sender_id=$2 AND m.recipient_id=$1)
    ORDER BY m.created_at LIMIT 200`, [req.user.id, id])).rows;
  await q("UPDATE swing_messages SET read_at=now() WHERE sender_id=$1 AND recipient_id=$2 AND read_at IS NULL", [id, req.user.id]);
  const out = [];
  for (const m of rows) {
    const mineMsg = m.sender_id === req.user.id;
    const used = m.media_id ? (await q("SELECT 1 FROM dating_previews WHERE user_id=$1 AND media_id=$2", [req.user.id, m.media_id])).rows.length > 0 : false;
    const covered = !!m.adult && !mineMsg && !isPremium(req.user);
    out.push({ id: m.id, mine: mineMsg, body: m.body, adult: !!m.adult, covered,
      previewUsed: used, mediaId: covered ? null : m.media_id, previewMediaId: covered ? m.media_id : null,
      mediaMime: m.media_mime, createdAt: m.created_at });
  }
  res.json({ messages: out, premium: isPremium(req.user) });
});
app.post("/api/swing/chat/:id", requireUser, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!(await swingMatch(req.user.id, id)) && !req.user.is_founder)
      return res.status(403).json({ error: "Solo pueden chatear si hay match." });
    const blocked = await blockedIds(req.user.id);
    if (blocked.includes(id)) return res.status(403).json({ error: "No puedes escribir a esta persona." });
    if (req.body.dataUrl && !isPremium(req.user))
      return res.status(402).json({ error: "Mandar fotos en el chat es Premium ($69 los primeros 3 meses, después $89). El texto es gratis.", price: priceFor(req.user).price });
    const adult = req.body.adult === true;
    let mediaId = null;
    if (req.body.dataUrl) mediaId = await saveMedia(req.user.id, req.body.dataUrl, adult);
    const body = clean(req.body.body, 2000);
    if (!body && !mediaId) return res.status(400).json({ error: "Escribe un mensaje o manda una foto." });
    const m = (await q(`INSERT INTO swing_messages (sender_id,recipient_id,body,media_id,adult)
      VALUES ($1,$2,$3,$4,$5) RETURNING id`, [req.user.id, id, body, mediaId, adult])).rows[0];
    await notify(id, "swing", `${req.user.name} te escribió en Swingers.`);
    res.json({ ok: true, id: m.id });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ---------- Premium ($69 los primeros 3 meses, después $89) (tarjeta $98 / transferencia $89, concepto «plaza») ----------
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
    (CASE WHEN premium_until>now() AND trial_started_at IS NULL THEN premium_until
          WHEN premium_until>now() AND premium_payments>0 THEN premium_until ELSE now() END) + interval '30 days',
    premium_payments = premium_payments + 1
    WHERE id=$1`, [user.id]);
  await notify(user.id, "premium", "Tu Premium de La Plaza quedó activo por 30 días.");
  await sendEmail(user.email, "Tu Premium quedó activo — La Plaza",
    `Hola,\n\nTu pago de $${amount} MXN quedó confirmado y tu Premium de La Plaza ya está activo por 30 días.`);
  return true;
}
app.get("/api/premium", requireUser, (req, res) => res.json({
  premium: isPremium(req.user), premiumUntil: req.user.premium_until,
  trial: !!(req.user.trial_started_at && !(req.user.premium_payments > 0) && isPremium(req.user)),
  trialDays: TRIAL_DAYS, ...priceFor(req.user), priceLater: PRICE, priceText: PRICE_TEXT, concept: CONCEPT,
  clabe: process.env.PAYMENT_CLABE || "", cardAvailable: !!stripe,
  stripeLink: process.env.STRIPE_LINK_PREMIUM || "" }));
app.post("/api/premium/checkout", requireUser, async (req, res) => {
  if (!stripe) return res.status(400).json({ error: "Tarjeta no disponible por ahora; paga por transferencia." });
  const session = await stripe.checkout.sessions.create({
    mode: "payment", customer_email: req.user.email,
    line_items: [{ price_data: { currency: "mxn", unit_amount: priceFor(req.user).priceCard * 100,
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
        await activatePremium(Number(s.metadata.user_id) || null, s.customer_email, (s.amount_total || 0) / 100 || PRICE_CARD, "tarjeta", `stripe:${s.id}`);
    }
    res.json({ received: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// Revisión SPEI en Gmail: concepto exacto «plaza», monto $69 (primeros 3 meses) o $89.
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
    const intents = (await q("SELECT * FROM creator_payment_intents WHERE status='pending' ORDER BY created_at DESC LIMIT 100")).rows;
    let matchedIntent = false;
    for (const intent of intents) {
      if (!hay.includes(intent.concept)) continue;
      const amt = new RegExp(`\\$?\\s?${intent.amount_mxn}(?:\\.00)?\\b`);
      if (!amt.test(hay)) continue;
      if (await confirmCreatorIntent(intent, `spei:${m.id}`)) activated++;
      matchedIntent = true; break;
    }
    if (matchedIntent) continue;
    if (!hay.includes(CONCEPT)) continue;
    const amountMatch = hay.match(/\$?\s?(69|89)(?:\.00)?\b/);
    if (!amountMatch) continue;
    const paidAmount = Number(amountMatch[1]);
    // Atribución: correo del pagador si aparece; si no, único Premium esperando no se adivina:
    // se registra el pago y el fundador lo ve en su panel.
    const emailMatch = hay.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/);
    const payer = emailMatch ? (await q("SELECT * FROM users WHERE email=$1", [emailMatch[0]])).rows[0] : null;
    if (payer && priceFor(payer).price !== paidAmount) continue; // monto según su mes: 69 promo / 89 normal
    const ok = await activatePremium(payer?.id || null, emailMatch?.[0] || "", paidAmount, "transferencia", `spei:${m.id}`);
    if (ok) activated++;
  }
  return { checked: messages.length, activated };
}
async function sweep() {
  // Corte inmediato al vencer sin pago: premium_until en el pasado = sin Premium.
  const expired = await q(`UPDATE users SET premium_until=NULL
    WHERE premium_until IS NOT NULL AND premium_until<=now() AND is_founder=FALSE RETURNING id`);
  const expiredSubs = await q(`DELETE FROM creator_subscriptions WHERE expires_at<=now() RETURNING id`);
  const spei = await sweepSpei().catch(e => ({ note: e.message }));
  return { expired: expired.rows.length, expiredCreatorSubs: expiredSubs.rows.length, spei };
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
  const creatorTotals = (await q(`SELECT COALESCE(SUM(gross_mxn),0)::int AS gross,
    COALESCE(SUM(commission_mxn),0)::int AS commission, COALESCE(SUM(net_mxn),0)::int AS net
    FROM creator_payments`)).rows[0];
  const pendingVerifications = (await q(`SELECT c.*, u.name, u.email FROM creators c
    JOIN users u ON u.id=c.user_id WHERE c.verification_status='pending' ORDER BY c.created_at`)).rows;
  const creatorBalances = [];
  for (const c of (await q(`SELECT c.*, u.name FROM creators c JOIN users u ON u.id=c.user_id ORDER BY c.created_at`)).rows)
    creatorBalances.push({ userId: c.user_id, name: c.name, code: c.code, price: c.price_mxn,
      status: c.verification_status, clabe: c.clabe, ...(await creatorBalance(c.user_id)) });
  const payoutRequests = (await q(`SELECT pr.*, u.name FROM creator_payout_requests pr
    JOIN users u ON u.id=pr.creator_id WHERE pr.status='pending' ORDER BY pr.created_at`)).rows;
  res.json({ users, premium, payments, reports, creatorTotals, pendingVerifications, creatorBalances, payoutRequests });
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

app.post("/api/admin/users/:id/expire-trial", requireUser, requireFounder, async (req, res) => {
  await q(`UPDATE users SET premium_until=NULL WHERE id=$1 AND is_founder=FALSE AND premium_payments=0`,
    [Number(req.params.id)]);
  res.json({ ok: true });
});
app.post("/api/admin/creators/:id/verify", requireUser, requireFounder, async (req, res) => {
  const approve = req.body.approve !== false;
  const c = (await q(`UPDATE creators SET verification_status=$2, verified_at=CASE WHEN $2='approved' THEN now() ELSE NULL END
    WHERE user_id=$1 RETURNING *`, [Number(req.params.id), approve ? "approved" : "rejected"])).rows[0];
  if (!c) return res.status(404).json({ error: "Creadora no encontrada." });
  await notify(c.user_id, "creator", approve
    ? "Tu verificación quedó aprobada. Ya puedes publicar para tus suscriptores. Tu parte: 85% de cada pago."
    : "Tu verificación no fue aprobada. Sube de nuevo tu identificación y selfie.");
  res.json({ ok: true, status: c.verification_status });
});
app.post("/api/admin/payouts/:id/paid", requireUser, requireFounder, async (req, res) => {
  const r = (await q(`UPDATE creator_payout_requests SET status='paid', paid_at=now()
    WHERE id=$1 AND status='pending' RETURNING *`, [Number(req.params.id)])).rows[0];
  if (!r) return res.status(404).json({ error: "Pago no encontrado o ya pagado." });
  await notify(r.creator_id, "creator", `Salvador te pagó $${r.amount_mxn} a tu CLABE.`);
  res.json({ ok: true, amount: r.amount_mxn });
});
app.post("/api/admin/intents/:id/confirm", requireUser, requireFounder, async (req, res) => {
  const intent = (await q("SELECT * FROM creator_payment_intents WHERE id=$1", [Number(req.params.id)])).rows[0];
  if (!intent) return res.status(404).json({ error: "Pago no encontrado." });
  const ok = await confirmCreatorIntent(intent, `manual:${intent.id}:${Date.now()}`);
  res.json({ ok });
});

// ---------- Reglas / aviso legal ----------
app.get("/api/rules", (_req, res) => res.json({ rules: [
  "La Plaza es solo para mayores de 18 años. Al registrarte declaras tu fecha de nacimiento real.",
  "Contenido de adultos: permitido entre adultos, siempre marcado como «contenido de adultos». Se muestra tapado: gratis puedes ver cada publicación por 1 segundo una sola vez; para seguir viendo, Premium.",
  "Prohibido siempre: contenido de menores de edad, contenido sin consentimiento de las personas que aparecen, y cualquier contenido ilegal. Quien lo suba pierde su cuenta de inmediato y el caso se reporta a las autoridades.",
  "Reporta lo que veas ilegal o sin consentimiento con el botón Reportar. Bloquea a quien no quieras ver.",
  "Premium: 2 días gratis al registrarte (una sola vez por cuenta, sin tarjeta). Después $69 MXN al mes los primeros 3 meses y $89 al mes en adelante, por transferencia (concepto «plaza») o tarjeta con comisión incluida ($76 promo / $98 normal). Al vencer sin pago, se corta de inmediato.",
  "Creadoras: verifican su mayoría de edad con identificación y selfie (solo las ve el fundador). Cada suscripción se reparte 85% para la creadora y 15% para La Plaza. Los pagos llegan a La Plaza por transferencia y a cada creadora se le deposita su 85% a su CLABE.",
  "Swingers: parejas, chicas unicornio, chicos y cornudos conociéndose entre adultos. Regla de oro: todo con consentimiento de todas las partes; un «no» es no, sin discusión. Respeta los límites y reglas que cada perfil escribe.",
  "En Swingers y Citas es conocer gente, no contratar: prohibidos los servicios sexuales pagados y los anuncios de prostitución. Quien ofrezca o pida eso pierde su cuenta.",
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
