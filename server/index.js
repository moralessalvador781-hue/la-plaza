// La Plaza — red social SOLO para mayores de 18 años.
// Contenido de adultos permitido entre adultos verificados, marcado y
// tapado: gratis ve 1 segundo una sola vez por publicación (control en
// servidor), Premium y fundador sin límite. Lo ilegal se reporta,
// se revisa en el panel del fundador y se elimina con la cuenta.
import express from "express";
import pg from "pg";
import Stripe from "stripe";
import webpush from "web-push";
import { createHash, createHmac, randomBytes, randomInt, scryptSync, timingSafeEqual } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const BASE = process.env.PUBLIC_BASE_URL || `http://localhost:${PORT}`;
const PRICE = 119;         // Premium normal $119 MXN/mes desde el tercer mes (transferencia)
const PRICE_CARD = 129;    // tarjeta: comisión incluida, neto $119
const PRICE_PROMO = 69;    // primeros 2 meses pagados: $69 transferencia
const PRICE_PROMO_CARD = 76; // tarjeta promo: comisión incluida, neto $69
const PROMO_MONTHS = 2;
const TRIAL_DAYS = 1;      // 1 día gratis (24 horas) al registrarse, una sola vez
const priceFor = (u) => (u && (u.premium_payments || 0) >= PROMO_MONTHS)
  ? { price: PRICE, priceCard: PRICE_CARD, promo: false }
  : { price: PRICE_PROMO, priceCard: PRICE_PROMO_CARD, promo: true };
const PRICE_TEXT = "$69 al mes los primeros 2 meses, después $119";
const CONCEPT = "plaza";   // concepto SPEI exacto
const FOUNDER_CODE = process.env.FOUNDER_CLAIM_CODE || "";
const CRON_SECRET = process.env.CRON_SECRET || "";
const isProd = process.env.NODE_ENV === "production";

// ---------- Base de datos ----------
let pool;
if (process.env.DATABASE_URL) {
  pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: false } });
} else if (process.env.PG_MEM === "1") {
  const { newDb, DataType } = await import("pg-mem");
  const db = newDb();
  // Funciones que Neon sí tiene y pg-mem no (solo pruebas locales).
  db.public.registerFunction({ name: "length", args: [DataType.text], returns: DataType.integer,
    implementation: (t) => String(t ?? "").length });
  db.public.registerFunction({ name: "right", args: [DataType.text, DataType.integer], returns: DataType.text,
    implementation: (t, n) => String(t ?? "").slice(-n) });
  db.public.registerFunction({ name: "substring", args: [DataType.text, DataType.integer, DataType.integer],
    returns: DataType.text,
    implementation: (t, from, len) => String(t ?? "").slice(from - 1, from - 1 + len) });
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
const COMMISSION = 0.21; // Salvador se queda 21%; la creadora recibe 79%.
const splitMoney = (gross) => { const commission = Math.round(gross * COMMISSION); return { commission, net: gross - commission }; };
const creatorCode = () => Array.from({length:4},()=>"ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[randomInt(32)]).join("");
const clean = (s, max = 2000) => String(s ?? "").trim().slice(0, max);
const RELATIONSHIPS = ["", "Soltero/a", "En una relación", "Casado/a", "Comprometido/a", "Es complicado", "Prefiero no decirlo"];
const pubUser = (u) => {
  if (!u) return u;
  const birth = u.birth_date ? new Date(u.birth_date) : null;
  return { id: u.id, name: u.name, city: u.city, bio: u.bio, photoMediaId: u.photo_media_id,
    profileVideoMediaId: u.profile_video_media_id || null,
    profileVideoDurationSeconds: u.profile_video_duration_seconds || null,
    coverMediaId: u.cover_media_id || null, coverVideoMediaId: u.cover_video_media_id || null,
    coverVideoDurationSeconds: u.cover_video_duration_seconds || null,
    coverPosX: u.cover_pos_x ?? 50, coverPosY: u.cover_pos_y ?? 50, coverZoom: u.cover_zoom ?? 1,
    work: u.work || "", studies: u.studies || "",
    relationship: u.relationship || "",
    birthdayDay: u.birthday_day ?? (birth ? birth.getUTCDate() : null),
    birthdayMonth: u.birthday_month ?? (birth ? birth.getUTCMonth() + 1 : null),
    premium: isPremium(u), founder: !!u.is_founder };
};
// Salvador, como fundador/dueño, tiene cuenta de creador gratis y verificada
// automáticamente: sin identificación, sin pago y sin comisión (100% para él).
async function ensureFounderCreator(user) {
  if (!user?.id) return null;
  const founder = user.is_founder ? user :
    (await q("SELECT * FROM users WHERE id=$1 AND is_founder=TRUE", [user.id])).rows[0];
  if (!founder) return null;
  let c = (await q("SELECT * FROM creators WHERE user_id=$1", [founder.id])).rows[0];
  if (c) {
    if (c.verification_status !== "approved")
      c = (await q(`UPDATE creators SET verification_status='approved', verified_at=COALESCE(verified_at,now())
        WHERE user_id=$1 RETURNING *`, [founder.id])).rows[0];
    return c;
  }
  for (let i = 0; i < 10 && !c; i++) {
    try {
      c = (await q(`INSERT INTO creators (user_id,code,price_mxn,bio,verification_status,verified_at)
        VALUES ($1,$2,99,'Cuenta oficial del fundador de La Plaza.','approved',now()) RETURNING *`,
        [founder.id, creatorCode()])).rows[0];
    } catch { /* código repetido: reintenta */ }
  }
  return c;
}
// Si la cuenta de fundador ya existía antes de esta función, se crea sola al arrancar.
for (const founder of (await q("SELECT * FROM users WHERE is_founder=TRUE")).rows)
  await ensureFounderCreator(founder);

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

// Avisos de publicaciones e historias nuevas: a amigos (y miembros del
// grupo o suscriptores si aplica), dentro de la app y push si hay llaves
// VAPID. Sin filtrar contenido: solo quién publicó y dónde.
async function notifyNewContent(author, { groupId = null, creatorOnly = false, story = false } = {}) {
  const blocked = await blockedIds(author.id);
  let rows;
  if (creatorOnly) {
    rows = (await q(`SELECT subscriber_id AS id FROM creator_subscriptions
      WHERE creator_id=$1 AND expires_at>now()`, [author.id])).rows;
  } else if (groupId) {
    rows = (await q("SELECT user_id AS id FROM group_members WHERE group_id=$1", [groupId])).rows;
  } else {
    rows = (await q(`SELECT CASE WHEN requester_id=$1 THEN addressee_id ELSE requester_id END AS id
      FROM friendships WHERE status='accepted' AND (requester_id=$1 OR addressee_id=$1)`,
      [author.id])).rows;
  }
  const where = groupId ? "en un grupo" : "en La Plaza";
  const body = story ? `${author.name} subió una historia nueva ${where}.`
    : creatorOnly ? `${author.name} publicó contenido nuevo para sus suscriptores.`
    : `${author.name} hizo una publicación nueva ${where}.`;
  const seen = new Set();
  for (const r of rows) {
    if (r.id === author.id || blocked.includes(r.id) || seen.has(r.id)) continue;
    seen.add(r.id);
    await notify(r.id, story ? "story" : "post", body, "feed");
  }
}

// ---------- App ----------
const app = express();
// Render Free = 512 MB: dos videos grandes a la vez (JSON base64 de hasta
// ~133 MB cada uno) tiran el proceso por memoria (pasó 2026-12-13 12:58).
// Solo UNA subida grande a la vez; la segunda espera reintentando.
let bigUploadBusy = false;
app.use((req, res, next) => {
  const len = Number(req.headers["content-length"] || 0);
  if (len <= 8 * 1024 * 1024) return next();
  if (bigUploadBusy)
    return res.status(503).json({ error: "Se está subiendo otro video. Espera unos segundos y reintenta." });
  bigUploadBusy = true;
  const release = () => { bigUploadBusy = false; };
  res.on("finish", release); res.on("close", release);
  next();
});
app.use(express.json({ limit: "150mb" })); // video de 100 MB en base64 + margen
app.get("/health", (_req, res) => res.json({ ok: true, app: "la-plaza" }));

const sessionCache = new Map(); // tokenHash -> {user, at}; 30 s
async function currentUser(req) {
  const cookie = req.headers.cookie || "";
  const m = cookie.match(/plaza_session=([a-f0-9]+)/) ||
    String(req.headers.authorization || "").match(/^Bearer ([a-f0-9]+)$/);
  if (!m) return null;
  const key = hashToken(m[1]), hit = sessionCache.get(key);
  if (hit && Date.now() - hit.at < 30000) return hit.user;
  const r = await q(`SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id
    WHERE s.token_hash=$1 AND s.expires_at>now()`, [key]);
  const u = r.rows[0];
  const user = (!u || u.suspended) ? null : u;
  if (sessionCache.size > 500) sessionCache.clear();
  sessionCache.set(key, { user, at: Date.now() });
  return user;
}
// Cualquier cambio (pago, vencer prueba, perfil) limpia la caché de sesión
// para que se refleje al instante; las lecturas siguen saliendo de memoria.
app.use((req, res, next) => {
  if (req.method !== "GET") res.on("finish", () => sessionCache.clear());
  next();
});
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
  return token;
}
const notIn = (ids) => `(${[...ids.map(Number).filter(Boolean), 0].join(",")})`;
const blockedIds = async (uid) =>
  (await q("SELECT blocked_id FROM blocks WHERE blocker_id=$1 UNION SELECT blocker_id FROM blocks WHERE blocked_id=$1", [uid])).rows.map(r => r.blocked_id);
async function areFriends(a, b) {
  const r = await q(`SELECT 1 FROM friendships WHERE status='accepted' AND
    ((requester_id=$1 AND addressee_id=$2) OR (requester_id=$2 AND addressee_id=$1))`, [a, b]);
  return r.rows.length > 0;
}
// Al fundador NO le escribe cualquiera: solo quien él acepte como amigo
// o a quien él haya escrito directamente. El «mensaje a todos»
// (broadcast) no desbloquea respuesta.
async function canWriteToFounder(senderId, founderId) {
  if (await areFriends(senderId, founderId)) return true;
  const r = await q(`SELECT 1 FROM messages WHERE sender_id=$1 AND recipient_id=$2
    AND broadcast=FALSE LIMIT 1`, [founderId, senderId]);
  return r.rows.length > 0;
}
async function canMessage(sender, recipientId) {
  if (sender.is_founder) return true;
  const rec = (await q("SELECT is_founder FROM users WHERE id=$1 AND suspended=FALSE", [recipientId])).rows[0];
  if (!rec) return false;
  if (rec.is_founder) return canWriteToFounder(sender.id, recipientId);
  return areFriends(sender.id, recipientId);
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
  let user = (await q("SELECT * FROM users WHERE email=$1", [email])).rows[0];
  const isNew = !user;
  if (!user) {
    // Registro nuevo: fecha de nacimiento y reglas, obligatorias.
    const birth = clean(req.body.birthDate, 10);
    if (!birth || isNaN(Date.parse(birth))) return res.status(400).json({ error: "Falta tu fecha de nacimiento.", needProfile: true });
    if (ageOf(birth) < 18) return res.status(403).json({ error: "La Plaza es solo para mayores de 18 años." });
    if (req.body.acceptRules !== true) return res.status(400).json({ error: "Acepta las reglas para registrarte.", needProfile: true });
    const name = clean(req.body.name, 80);
    if (!name) return res.status(400).json({ error: "Falta tu nombre.", needProfile: true });
    user = (await q(`INSERT INTO users (email,name,city,birth_date,trial_started_at,premium_until)
      VALUES ($1,$2,$3,$4,now(),now()+interval '1 day') RETURNING *`,
      [email, name, clean(req.body.city, 80), birth])).rows[0];
    await notify(user.id, "premium", "Tienes 1 día gratis de Premium. Al terminar, $69 al mes los primeros 2 meses, después $119.");
  }
  if (user.suspended) return res.status(403).json({ error: "Tu cuenta está suspendida." });
  await q("UPDATE login_codes SET used=TRUE WHERE id=$1", [row.id]);
  await ensureFounderCreator(user);
  const token = await startSession(res, user.id, user.is_founder ? 3650 : 90);
  res.json({ ok: true, token, user: pubUser(user), isNew });
});
app.post("/api/auth/logout", requireUser, async (req, res) => {
  const m = (req.headers.cookie || "").match(/plaza_session=([a-f0-9]+)/) ||
    String(req.headers.authorization || "").match(/^Bearer ([a-f0-9]+)$/);
  if (m) await q("DELETE FROM sessions WHERE token_hash=$1", [hashToken(m[1])]);
  res.setHeader("Set-Cookie", "plaza_session=; HttpOnly; Path=/; Max-Age=0");
  res.json({ ok: true });
});
app.get("/api/me", requireUser, async (req, res) => { await ensureFounderCreator(req.user);
  const unread = (await q("SELECT COUNT(*)::int AS n FROM notifications WHERE user_id=$1 AND read_at IS NULL", [req.user.id])).rows[0].n;
  res.json({ user: { ...pubUser(req.user), unreadNotifications: unread },
  ...priceFor(req.user), priceLater: PRICE, priceText: PRICE_TEXT, trialDays: TRIAL_DAYS, concept: CONCEPT }); });
app.post("/api/me", requireUser, async (req, res) => {
  const cur = req.user;
  const pick = (key, max) => req.body[key] === undefined ? (cur[key] ?? "") : clean(req.body[key], max);
  const relationship = req.body.relationship === undefined ? (cur.relationship || "")
    : clean(req.body.relationship, 40);
  if (!RELATIONSHIPS.includes(relationship))
    return res.status(400).json({ error: "Estado civil no válido." });
  const bDay = req.body.birthdayDay === undefined ? cur.birthday_day
    : (req.body.birthdayDay === "" || req.body.birthdayDay === null ? null : Number(req.body.birthdayDay));
  const bMonth = req.body.birthdayMonth === undefined ? cur.birthday_month
    : (req.body.birthdayMonth === "" || req.body.birthdayMonth === null ? null : Number(req.body.birthdayMonth));
  if ((bDay !== null && !(bDay >= 1 && bDay <= 31)) || (bMonth !== null && !(bMonth >= 1 && bMonth <= 12)))
    return res.status(400).json({ error: "Cumpleaños no válido: día 1-31 y mes 1-12." });
  const u = (await q(`UPDATE users SET name=CASE WHEN $2='' THEN name ELSE $2 END, city=$3, bio=$4,
      work=$5, studies=$6, relationship=$7, birthday_day=$8, birthday_month=$9
    WHERE id=$1 RETURNING *`,
    [req.user.id, clean(req.body.name, 80), pick("city", 80), pick("bio", 300),
     pick("work", 120), pick("studies", 120), relationship, bDay, bMonth])).rows[0];
  // Nombre y ciudad se ven al instante también en Citas y Swingers
  // (guardaban su propia copia y quedaba el nombre viejo).
  await q("UPDATE dating_profiles SET display_name=$2, city=$3 WHERE user_id=$1",
    [u.id, u.name, u.city]).catch(() => {});
  await q("UPDATE swing_profiles SET display_name=$2, city=$3 WHERE user_id=$1",
    [u.id, u.name, u.city]).catch(() => {});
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
  await ensureFounderCreator({ ...user, is_founder: true });
  const token = await startSession(res, user.id, 3650);
  res.json({ ok: true, token, user: pubUser({ ...user, is_founder: true }) });
});
app.post("/api/founder/login", async (req, res) => {
  const row = (await q("SELECT value FROM settings WHERE key='founder_pin'")).rows[0];
  if (!row || !verifySecret(clean(req.body.pin, 20), row.value))
    return res.status(403).json({ error: "PIN incorrecto." });
  const user = (await q("SELECT * FROM users WHERE is_founder=TRUE ORDER BY id LIMIT 1")).rows[0];
  if (!user) return res.status(404).json({ error: "Fundador no reclamado." });
  await ensureFounderCreator(user);
  const token = await startSession(res, user.id, 3650);
  res.json({ ok: true, token, user: pubUser(user) });
});

// ---------- Media (foto/video, con marca de adultos) ----------
// La foto se comprime sola en el teléfono (1600 px, JPEG 0.85); el tope del
// servidor es solo red de seguridad para fotos que no se pudieron comprimir.
const MAX_PHOTO = 25 * 1024 * 1024, MAX_VIDEO = 100 * 1024 * 1024;
// Tamaño real sin decodificar: decodificar un video de 100 MB solo para
// medirlo duplicaba la memoria y ayudó al reinicio por OOM.
const b64Bytes = (b64) => Math.floor(b64.length * 3 / 4) -
  (b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0);
// Backblaze B2 (compatible S3): los medios viven fuera de Neon para no quemar
// su transferencia. Sin llaves B2_* en el entorno, todo sigue en base64.
const B2 = (process.env.B2_BUCKET && process.env.B2_KEY_ID && process.env.B2_APP_KEY)
  ? { bucket: process.env.B2_BUCKET, keyId: process.env.B2_KEY_ID, appKey: process.env.B2_APP_KEY,
      endpoint: (process.env.B2_ENDPOINT || "https://s3.us-west-004.backblazeb2.com").replace(/\/$/, ""),
      region: process.env.B2_REGION || "us-west-004" }
  : null;
async function b2Fetch(method, key, { body = null, contentType = "", range = "" } = {}) {
  const url = new URL(`${B2.endpoint}/${B2.bucket}/${key}`);
  const now = new Date(), amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, ""), date = amzDate.slice(0, 8);
  const payloadHash = createHash("sha256").update(body || "").digest("hex");
  const headers = { host: url.host, "x-amz-content-sha256": payloadHash, "x-amz-date": amzDate };
  if (contentType) headers["content-type"] = contentType;
  if (range) headers.range = range;
  const signed = Object.keys(headers).sort();
  const canonical = [method, url.pathname, "", signed.map(h => `${h}:${headers[h]}\n`).join(""),
    signed.join(";"), payloadHash].join("\n");
  const scope = `${date}/${B2.region}/s3/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope,
    createHash("sha256").update(canonical).digest("hex")].join("\n");
  const hmac = (k, s) => createHmac("sha256", k).update(s).digest();
  const signingKey = hmac(hmac(hmac(hmac("AWS4" + B2.appKey, date), B2.region), "s3"), "aws4_request");
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${B2.keyId}/${scope}, ` +
    `SignedHeaders=${signed.join(";")}, Signature=${createHmac("sha256", signingKey).update(toSign).digest("hex")}`;
  return fetch(url, { method, headers, body });
}
async function saveMedia(userId, dataUrl, adult, priv = false) {
  const m = String(dataUrl || "").match(/^data:([\w/+.-]+);base64,([A-Za-z0-9+/=]+)$/);
  if (!m) throw new Error("Archivo no válido.");
  const mime = m[1], bytes = b64Bytes(m[2]);
  if (mime.startsWith("image/") && bytes > MAX_PHOTO) throw new Error("La foto es demasiado pesada. Prueba con otra foto.");
  if (mime.startsWith("video/") && bytes > MAX_VIDEO) throw new Error("El video pasa de 100 MB. Elige uno más corto o de menor calidad.");
  if (!mime.startsWith("image/") && !mime.startsWith("video/")) throw new Error("Solo foto o video.");
  if (B2) {
    const r = await q("INSERT INTO media (owner_id,mime,data,adult,private,size_bytes) VALUES ($1,$2,'',$3,$4,$5) RETURNING id",
      [userId, mime, !!adult, !!priv, bytes]);
    const id = r.rows[0].id, key = `media/${id}`;
    try {
      const up = await b2Fetch("PUT", key, { body: Buffer.from(m[2], "base64"), contentType: mime });
      if (!up.ok) throw new Error("B2 " + up.status);
      await q("UPDATE media SET storage_key=$2 WHERE id=$1", [id, key]);
      return id;
    } catch (e) { // si B2 falla, el medio se guarda en la base como antes
      console.error("[b2] subida falló, respaldo en base:", e.message);
      await q("UPDATE media SET data=$2 WHERE id=$1", [id, m[2]]);
      return id;
    }
  }
  const r = await q("INSERT INTO media (owner_id,mime,data,adult,private,size_bytes) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id",
    [userId, mime, m[2], !!adult, !!priv, bytes]);
  return r.rows[0].id;
}
app.get("/media/:id", requireUser, async (req, res) => {
  const id = Number(req.params.id) || 0;
  const r = await q(`SELECT id,owner_id,mime,adult,private,storage_key,size_bytes,length(data) AS b64len,
    right(data,2) AS tail FROM media WHERE id=$1`, [id]);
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
  if (media.storage_key && B2) {
    // El archivo vive en B2: se sirve por pedazos (Range) sin pasar por Neon.
    const cacheableB2 = !media.adult && !media.private;
    const etagB2 = `"m${media.id}-${media.size_bytes || 0}"`;
    res.setHeader("Content-Type", media.mime);
    res.setHeader("Content-Disposition", "inline");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", cacheableB2 ? "private, max-age=31536000, immutable" : "private, no-store");
    if (cacheableB2) {
      res.setHeader("ETag", etagB2);
      if (req.headers["if-none-match"] === etagB2) return res.status(304).end();
    }
    const up = await b2Fetch("GET", media.storage_key, { range: String(req.headers.range || "") });
    if (!up.ok && up.status !== 206) return res.status(502).end();
    res.status(up.status === 206 ? 206 : 200);
    for (const h of ["content-length", "content-range"]) {
      const v = up.headers.get(h); if (v) res.setHeader(h, v);
    }
    const { Readable } = await import("node:stream");
    return Readable.fromWeb(up.body).pipe(res);
  }
  const total = Math.floor(Number(media.b64len) * 3 / 4) -
    (media.tail === "==" ? 2 : String(media.tail || "").endsWith("=") ? 1 : 0);
  const etag = `"m${media.id}-${total}"`;
  res.setHeader("Content-Type", media.mime);
  // Solo para ver en la app, nunca como archivo descargable.
  res.setHeader("Content-Disposition", "inline");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Accept-Ranges", "bytes");
  // Adultos y privados nunca se guardan en caché (la previa de 1 s manda);
  // lo demás es inmutable: el navegador lo reutiliza sin volver a Neon.
  const cacheable = !media.adult && !media.private;
  res.setHeader("Cache-Control", cacheable ? "private, max-age=31536000, immutable" : "private, no-store");
  if (cacheable) {
    res.setHeader("ETag", etag);
    if (req.headers["if-none-match"] === etag) return res.status(304).end();
  }
  // Rango pedido (video): se baja de Neon solo ese pedazo, máximo 4 MB.
  let start = 0, end = total - 1, partial = false;
  const range = String(req.headers.range || "").match(/^bytes=(\d*)-(\d*)$/);
  if (range && (range[1] || range[2])) {
    partial = true;
    if (!range[1]) { start = Math.max(0, total - Number(range[2])); }
    else { start = Number(range[1]); end = range[2] ? Math.min(Number(range[2]), total - 1) : total - 1; }
    if (start > end || start >= total) {
      res.setHeader("Content-Range", `bytes */${total}`);
      return res.status(416).end();
    }
    end = Math.min(end, start + 4 * 1024 * 1024 - 1);
  } else if (total > 8 * 1024 * 1024 && String(media.mime).startsWith("video/")) {
    partial = true; end = 4 * 1024 * 1024 - 1; // sin rango: primer tramo, no todo
  }
  const aStart = Math.floor(start / 3) * 3;
  const aEnd = Math.ceil((end + 1) / 3) * 3;
  // OJO: substring(data from $2 for $3) en Postgres real se lee como
  // SIMILAR (patrón + escape) y truena con "invalid escape string";
  // pg-mem lo aceptaba y la prueba no lo cachó. Forma de función + cast.
  const slice = (await q("SELECT substring(data, $2::int, $3::int) AS part FROM media WHERE id=$1",
    [media.id, aStart / 3 * 4 + 1, (aEnd - aStart) / 3 * 4])).rows[0]?.part || "";
  const buf = Buffer.from(slice, "base64").subarray(start - aStart, start - aStart + (end - start + 1));
  if (partial) {
    res.status(206);
    res.setHeader("Content-Range", `bytes ${start}-${end}/${total}`);
  }
  res.setHeader("Content-Length", buf.length);
  res.send(buf);
});
app.post("/api/me/photo", requireUser, async (req, res) => {
  try {
    if (!String(req.body.dataUrl || "").startsWith("data:image/"))
      return res.status(400).json({ error: "La foto de perfil debe ser una imagen. Para video usa «Video de perfil»." });
    const id = await saveMedia(req.user.id, req.body.dataUrl, false);
    await q("UPDATE users SET photo_media_id=$2 WHERE id=$1", [req.user.id, id]);
    // La foto de perfil se ve al instante también en Citas y Swingers.
    await q("UPDATE dating_profiles SET photo_media_id=$2, photo_adult=FALSE WHERE user_id=$1",
      [req.user.id, id]).catch(() => {});
    await q("UPDATE swing_profiles SET photo_media_id=$2, photo_adult=FALSE WHERE user_id=$1",
      [req.user.id, id]).catch(() => {});
    res.json({ ok: true, photoMediaId: id });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// Foto de perfil en movimiento: video de 1 segundo a 1:39; si dura
// más, se reproduce recortado a 1:39. El teléfono
// mide la duración antes de subir; el servidor vuelve a validar duración,
// tipo y peso para que no frene la app.
app.post("/api/me/profile-video", requireUser, async (req, res) => {
  try {
    const duration = Number(req.body.durationSeconds);
    if (!Number.isFinite(duration) || duration <= 0)
      return res.status(400).json({ error: "No se pudo leer la duración del video de perfil." });
    const effectiveDuration = Math.min(duration, 99);
    const match = String(req.body.dataUrl || "").match(/^data:(video\/[\w.+;-]+);base64,([A-Za-z0-9+/=]+)$/);
    if (!match) return res.status(400).json({ error: "Sube un video válido para tu perfil." });
    const bytes = b64Bytes(match[2]);
    if (bytes > 50 * 1024 * 1024)
      return res.status(400).json({ error: "El video de perfil pasa de 50 MB. Elige uno de menor calidad." });
    const id = await saveMedia(req.user.id, req.body.dataUrl, false);
    await q(`UPDATE users SET profile_video_media_id=$2,
      profile_video_duration_seconds=$3 WHERE id=$1`, [req.user.id, id, effectiveDuration]);
    res.json({ ok: true, profileVideoMediaId: id, profileVideoDurationSeconds: effectiveDuration });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.delete("/api/me/profile-video", requireUser, async (req, res) => {
  await q(`UPDATE users SET profile_video_media_id=NULL,
    profile_video_duration_seconds=NULL WHERE id=$1`, [req.user.id]);
  res.json({ ok: true });
});

// Encuadre de portada según la toma: x/y en % y zoom, con límites seguros.
const coverFrame = (b) => {
  const clamp = (v, lo, hi, def) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : def; };
  return { x: clamp(b?.coverPosX, 0, 100, 50), y: clamp(b?.coverPosY, 0, 100, 50),
    zoom: clamp(b?.coverZoom, 1, 3, 1) };
};
app.post("/api/me/cover", requireUser, async (req, res) => {
  try {
    if (!String(req.body.dataUrl || "").startsWith("data:image/"))
      return res.status(400).json({ error: "La foto de portada debe ser una imagen. Para video usa «Video de portada»." });
    const id = await saveMedia(req.user.id, req.body.dataUrl, false);
    const f = coverFrame(req.body);
    await q("UPDATE users SET cover_media_id=$2, cover_pos_x=$3, cover_pos_y=$4, cover_zoom=$5 WHERE id=$1",
      [req.user.id, id, f.x, f.y, f.zoom]);
    res.json({ ok: true, coverMediaId: id, coverPosX: f.x, coverPosY: f.y, coverZoom: f.zoom });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
// Portada en movimiento: video de 1 segundo a 1:39, en bucle sin sonido.
app.post("/api/me/cover-video", requireUser, async (req, res) => {
  try {
    const duration = Number(req.body.durationSeconds);
    if (!Number.isFinite(duration) || duration <= 0)
      return res.status(400).json({ error: "No se pudo leer la duración del video de portada." });
    const match = String(req.body.dataUrl || "").match(/^data:(video\/[\w.+;-]+);base64,([A-Za-z0-9+/=]+)$/);
    if (!match) return res.status(400).json({ error: "Sube un video válido para tu portada." });
    const bytes = b64Bytes(match[2]);
    if (bytes > 50 * 1024 * 1024)
      return res.status(400).json({ error: "El video de portada pasa de 50 MB. Elige uno de menor calidad." });
    const id = await saveMedia(req.user.id, req.body.dataUrl, false);
    const f = coverFrame(req.body);
    await q(`UPDATE users SET cover_video_media_id=$2, cover_video_duration_seconds=$3,
      cover_pos_x=$4, cover_pos_y=$5, cover_zoom=$6 WHERE id=$1`,
      [req.user.id, id, Math.min(duration, 99), f.x, f.y, f.zoom]);
    res.json({ ok: true, coverVideoMediaId: id, coverVideoDurationSeconds: Math.min(duration, 99),
      coverPosX: f.x, coverPosY: f.y, coverZoom: f.zoom });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
// Solo ajustar el encuadre de la portada actual, sin subir archivo nuevo.
app.post("/api/me/cover-position", requireUser, async (req, res) => {
  const f = coverFrame(req.body);
  await q("UPDATE users SET cover_pos_x=$2, cover_pos_y=$3, cover_zoom=$4 WHERE id=$1",
    [req.user.id, f.x, f.y, f.zoom]);
  res.json({ ok: true, coverPosX: f.x, coverPosY: f.y, coverZoom: f.zoom });
});
app.delete("/api/me/cover-video", requireUser, async (req, res) => {
  await q(`UPDATE users SET cover_video_media_id=NULL,
    cover_video_duration_seconds=NULL WHERE id=$1`, [req.user.id]);
  res.json({ ok: true });
});

// Perfil de una persona, como el de Facebook: portada, foto grande, datos,
// amigos, fotos y publicaciones propias.
app.get("/api/profile/:id", requireUser, async (req, res) => {
  const id = Number(req.params.id) || 0;
  const target = (await q("SELECT * FROM users WHERE id=$1 AND suspended=FALSE", [id])).rows[0];
  if (!target) return res.status(404).json({ error: "Perfil no encontrado." });
  const blocked = await blockedIds(req.user.id);
  if (blocked.includes(id) && id !== req.user.id)
    return res.status(403).json({ error: "No puedes ver este perfil." });
  const rel = (await q(`SELECT * FROM friendships WHERE
    (requester_id=$1 AND addressee_id=$2) OR (requester_id=$2 AND addressee_id=$1)`,
    [req.user.id, id])).rows[0];
  const friendRows = (await q(`SELECT u.* FROM friendships f JOIN users u
      ON u.id = CASE WHEN f.requester_id=$1 THEN f.addressee_id ELSE f.requester_id END
    WHERE f.status='accepted' AND (f.requester_id=$1 OR f.addressee_id=$1)
      AND u.suspended=FALSE AND u.id NOT IN ${notIn(blocked)}
    ORDER BY u.name LIMIT 60`, [id])).rows;
  const postRows = (await q(POST_SQL + " AND p.author_id=$2 ORDER BY p.created_at DESC LIMIT 50",
    [req.user.id, id])).rows;
  for (const p of postRows) {
    p.likes = (await q("SELECT COUNT(*)::int AS n FROM likes WHERE post_id=$1", [p.id])).rows[0].n;
    p.comments = (await q("SELECT COUNT(*)::int AS n FROM comments WHERE post_id=$1 AND hidden=FALSE", [p.id])).rows[0].n;
  }
  const photos = [];
  const seen = new Set();
  const addPhoto = (mediaId, adult) => {
    if (mediaId && !seen.has(mediaId) && (!adult || isPremium(req.user) || id === req.user.id)) {
      seen.add(mediaId); photos.push({ mediaId, adult: !!adult });
    }
  };
  addPhoto(target.cover_media_id, false);
  addPhoto(target.photo_media_id, false);
  for (const p of postRows)
    if (p.media_id && String(p.media_mime || "").startsWith("image")) addPhoto(p.media_id, p.adult);
  res.json({ user: pubUser(target), isMe: id === req.user.id,
    isFriend: rel?.status === "accepted",
    sent: rel?.status === "pending" && rel.requester_id === req.user.id,
    received: rel?.status === "pending" && rel.addressee_id === req.user.id,
    friendCount: friendRows.length,
    friends: friendRows.map(u => ({ id: u.id, name: u.name, photoMediaId: u.photo_media_id, profileVideoMediaId: u.profile_video_media_id || null, city: u.city })),
    photos: photos.slice(0, 30),
    posts: postRows.map(p => postView(p, req.user)) });
});

// Buscador de la barra superior: gente y grupos.
app.get("/api/search", requireUser, async (req, res) => {
  const term = clean(req.query.q, 60);
  if (!term) return res.json({ people: [], groups: [] });
  const like = "%" + term + "%";
  const blocked = await blockedIds(req.user.id);
  const people = (await q(`SELECT * FROM users WHERE suspended=FALSE AND id NOT IN ${notIn(blocked)}
    AND (name ILIKE $1 OR city ILIKE $1) ORDER BY name LIMIT 20`, [like])).rows;
  const groups = (await q(`SELECT g.*, (gm.user_id IS NOT NULL) AS joined FROM groups g
    LEFT JOIN group_members gm ON gm.group_id=g.id AND gm.user_id=$2
    WHERE g.name ILIKE $1 OR g.description ILIKE $1 ORDER BY g.created_at DESC LIMIT 20`,
    [like, req.user.id])).rows;
  for (const g of groups)
    g.members = (await q("SELECT COUNT(*)::int AS n FROM group_members WHERE group_id=$1", [g.id])).rows[0].n;
  res.json({ people: people.map(u => pubUser(u)),
    groups: groups.map(g => ({ id: g.id, name: g.name, description: g.description,
      members: g.members, joined: !!g.joined, ownerId: g.owner_id })) });
});

// ---------- Muro ----------
function postView(p, viewer) {
  const adult = !!p.adult;
  const canSee = !adult || p.author_id === viewer.id || viewer.is_founder ||
    (p.creator_id ? !!p.subscribed : isPremium(viewer));
  return { id: p.id, authorId: p.author_id, authorName: p.author_name, authorPhoto: p.author_photo, authorProfileVideo: p.author_profile_video || null,
    authorPremium: p.author_premium_until && new Date(p.author_premium_until) > new Date(),
    groupId: p.group_id, groupName: p.group_name, body: canSee ? p.body : "",
    mediaId: canSee ? p.media_id : null, mediaMime: p.media_mime, adult, covered: adult && !canSee,
    sharedPostId: p.shared_post_id, creatorId: p.creator_id || null, creatorCode: p.creator_code || null, creatorPrice: p.creator_price || null, subscribed: !!p.subscribed, previewUsed: !!p.preview_used, likes: Number(p.likes || 0), comments: Number(p.comments || 0),
    likedByMe: !!p.liked_by_me, createdAt: p.created_at };
}
// Conteos de Me gusta/comentarios en 2 consultas (antes 2 por publicación).
async function addPostCounts(rows) {
  if (!rows.length) return;
  const inList = `(${[...rows.map(p => Number(p.id)).filter(Boolean), 0].join(",")})`;
  const likes = (await q(`SELECT post_id, COUNT(*)::int AS n FROM likes
    WHERE post_id IN ${inList} GROUP BY post_id`)).rows;
  const comments = (await q(`SELECT post_id, COUNT(*)::int AS n FROM comments
    WHERE post_id IN ${inList} AND hidden=FALSE GROUP BY post_id`)).rows;
  const lBy = new Map(likes.map(r => [r.post_id, r.n]));
  const cBy = new Map(comments.map(r => [r.post_id, r.n]));
  for (const p of rows) { p.likes = lBy.get(p.id) || 0; p.comments = cBy.get(p.id) || 0; }
}
const POST_SQL = `SELECT p.*, u.name AS author_name, u.photo_media_id AS author_photo, u.profile_video_media_id AS author_profile_video,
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
  await addPostCounts(rows);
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
      : { error: "Paga Premium ($69 los primeros 2 meses, después $119) para seguir viendo.", previewUsed: true,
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
    await notifyNewContent(req.user, { groupId, creatorOnly });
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
  const rows = (await q(`SELECT c.*, u.name AS author_name, u.photo_media_id AS author_photo, u.profile_video_media_id AS author_profile_video
    FROM comments c JOIN users u ON u.id=c.author_id
    WHERE c.post_id=$1 AND c.hidden=FALSE ORDER BY c.created_at`, [Number(req.params.id)])).rows;
  res.json({ comments: rows.map(c => ({ id: c.id, authorId: c.author_id, authorName: c.author_name,
    authorPhoto: c.author_photo, authorProfileVideo: c.author_profile_video || null, body: c.body, createdAt: c.created_at })) });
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
  await notifyNewContent(req.user, {});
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
  const rows = (await q(`SELECT s.*, u.name AS author_name, u.photo_media_id AS author_photo,
      u.profile_video_media_id AS author_profile_video, m.mime AS media_mime FROM stories s
    JOIN users u ON u.id=s.author_id LEFT JOIN media m ON m.id=s.media_id
    WHERE s.created_at > now()-interval '24 hours' AND u.suspended=FALSE
      AND s.author_id NOT IN ${notIn(blocked)}
    ORDER BY (s.author_id=$1) DESC, s.created_at DESC LIMIT 100`, [req.user.id])).rows;
  res.json({ stories: rows.map(s => {
    const canSee = !s.adult || isPremium(req.user) || s.author_id === req.user.id;
    return { id: s.id, authorId: s.author_id, authorName: s.author_name,
      authorPhoto: s.author_photo, authorProfileVideo: s.author_profile_video || null,
      body: canSee ? s.body : "",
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
    await notifyNewContent(req.user, { story: true });
    res.json({ ok: true, id: s.id });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
// Borrar historia: la propia, y el fundador puede borrar cualquiera.
app.delete("/api/stories/:id", requireUser, async (req, res) => {
  const id = Number(req.params.id);
  const story = (await q("SELECT id, author_id FROM stories WHERE id=$1", [id])).rows[0];
  if (!story) return res.status(404).json({ error: "Historia no encontrada." });
  if (story.author_id !== req.user.id && !req.user.is_founder)
    return res.status(403).json({ error: "Solo puedes borrar tus historias." });
  await q("DELETE FROM stories WHERE id=$1", [id]);
  res.json({ ok: true });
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
  const meRow = (await q("SELECT lat,lng FROM users WHERE id=$1", [req.user.id])).rows[0];
  const people = rows.map(u => ({ ...pubUser(u), isFriend: !!u.is_friend, sent: !!u.sent, received: !!u.received,
    distanceKm: (meRow?.lat != null && u.lat != null)
      ? nearbyDistanceKm(meRow.lat, meRow.lng, u.lat, u.lng) : null }));
  if (req.query.nearby === "1")
    people.sort((a, b) => (a.distanceKm ?? 1e9) - (b.distanceKm ?? 1e9));
  res.json({ people, hasLocation: meRow?.lat != null });
});
// Gente cercana: GPS opcional, redondeado a ~1 km.
const roundNearbyCoord = (v) => Math.round(Number(v) * 100) / 100;
const nearbyDistanceKm = (aLat, aLng, bLat, bLng) => {
  const R = 6371, rad = d => d * Math.PI / 180;
  const dLat = rad(bLat - aLat), dLng = rad(bLng - aLng);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(dLng / 2) ** 2;
  return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)) * 10) / 10;
};
app.post("/api/me/location", requireUser, async (req, res) => {
  const lat = Number(req.body.lat), lng = Number(req.body.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180)
    return res.status(400).json({ error: "Ubicación no válida." });
  await q("UPDATE users SET lat=$2, lng=$3, location_updated_at=now() WHERE id=$1",
    [req.user.id, roundNearbyCoord(lat), roundNearbyCoord(lng)]);
  res.json({ ok: true });
});
// Bienvenida: agregar a TODOS los ya registrados,
// sin importar de dónde sean, con un solo botón. Sin duplicar.
app.post("/api/friends/add-all", requireUser, async (req, res) => {
  const blocked = await blockedIds(req.user.id);
  const rows = (await q(`SELECT id FROM users WHERE id<>$1 AND suspended=FALSE
    AND id NOT IN ${notIn(blocked)}`, [req.user.id])).rows;
  let sent = 0;
  for (const r of rows) {
    const existing = await q(`SELECT 1 FROM friendships WHERE
      (requester_id=$1 AND addressee_id=$2) OR (requester_id=$2 AND addressee_id=$1)`,
      [req.user.id, r.id]);
    if (existing.rows.length) continue;
    await q("INSERT INTO friendships (requester_id,addressee_id) VALUES ($1,$2) ON CONFLICT DO NOTHING",
      [req.user.id, r.id]);
    await notify(r.id, "friend", `${req.user.name} te envió una solicitud de amistad.`);
    sent++;
  }
  res.json({ ok: true, sent, total: rows.length });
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
  const other = (await q("SELECT is_founder FROM users WHERE id=$1", [id])).rows[0];
  res.json({ canReply: await canMessage(req.user, id), founderChat: !!other?.is_founder,
    messages: rows.map(m => {
    const mine = m.sender_id === req.user.id;
    const locked = !!m.price_mxn && !mine && !m.unlocked && !req.user.is_founder;
    return { id: m.id, mine, body: m.body, createdAt: m.created_at, price: m.price_mxn,
      broadcast: !!m.broadcast,
      locked, mediaId: locked ? null : m.media_id, mediaMime: m.media_mime };
  }) });
});
app.post("/api/messages/:id", requireUser, async (req, res) => {
  const id = Number(req.params.id), body = clean(req.body.body, 2000);
  if (!body) return res.status(400).json({ error: "Escribe un mensaje." });
  const recipient = (await q("SELECT is_founder FROM users WHERE id=$1 AND suspended=FALSE", [id])).rows[0];
  if (!recipient) return res.status(404).json({ error: "Usuario no encontrado." });
  if (!(await canMessage(req.user, id)))
    return res.status(403).json({ error: recipient.is_founder
      ? "Salvador solo recibe mensajes de quien él acepte como amigo o a quien él escriba primero."
      : "Solo puedes escribir a tus amigos. Envíale una solicitud primero." });
  const blocked = await blockedIds(req.user.id);
  if (blocked.includes(id)) return res.status(403).json({ error: "No puedes escribir a esta persona." });
  const m = (await q("INSERT INTO messages (sender_id,recipient_id,body) VALUES ($1,$2,$3) RETURNING id",
    [req.user.id, id, body])).rows[0];
  await notify(id, "message", `${req.user.name} te escribió un mensaje.`);
  res.json({ ok: true, id: m.id });
});

// ---------- Videollamadas (WebRTC, señalización propia) ----------
// Entre TODOS los usuarios, no solo amigos. Al fundador se mantiene su
// regla: solo lo llama quien él acepte como amigo o a quien él haya
// escrito directamente. El fundador sí puede llamar a quien quiera.
// La señalización vive en memoria (oferta/respuesta/candidatos ICE por
// sondeo); el audio y video van directo entre teléfonos (WebRTC + STUN
// público). Sin servidor TURN: en redes muy cerradas puede no conectar.
const calls = new Map(); // id -> {id,from,to,fromName,offer,answer,status,iceForCaller:[],iceForCallee:[],createdAt}
const cleanCalls = () => { const t = Date.now();
  for (const [id, c] of calls) if (t - c.createdAt > 5 * 60 * 1000) calls.delete(id); };
async function canCall(caller, recipientId) {
  if (caller.id === recipientId) return false;
  const rec = (await q("SELECT is_founder FROM users WHERE id=$1 AND suspended=FALSE", [recipientId])).rows[0];
  if (!rec) return false;
  if (caller.is_founder) return true;
  if (rec.is_founder) return canWriteToFounder(caller.id, recipientId);
  return true; // entre todos los usuarios
}
app.post("/api/calls", requireUser, async (req, res) => {
  cleanCalls();
  const to = Number(req.body.toUserId);
  const offer = req.body.offer;
  if (!to || !offer?.sdp) return res.status(400).json({ error: "Falta a quién llamar." });
  const recipient = (await q("SELECT is_founder FROM users WHERE id=$1 AND suspended=FALSE", [to])).rows[0];
  if (!recipient) return res.status(404).json({ error: "Usuario no encontrado." });
  if (!(await canCall(req.user, to)))
    return res.status(403).json({ error: "Salvador solo recibe videollamadas de quien él acepte como amigo o a quien él escriba primero." });
  const blocked = await blockedIds(req.user.id);
  if (blocked.includes(to)) return res.status(403).json({ error: "No puedes llamar a esta persona." });
  const id = randomBytes(12).toString("hex");
  calls.set(id, { id, from: req.user.id, to, fromName: req.user.name,
    offer, answer: null, status: "ringing", iceForCaller: [], iceForCallee: [], createdAt: Date.now() });
  await notify(to, "call", `📹 ${req.user.name} te está llamando por video.`, "messages");
  res.json({ ok: true, callId: id });
});
app.get("/api/calls/incoming", requireUser, async (req, res) => {
  cleanCalls();
  const incoming = [...calls.values()]
    .filter(c => c.to === req.user.id && c.status === "ringing")
    .map(c => ({ callId: c.id, fromId: c.from, fromName: c.fromName, offer: c.offer }));
  res.json({ incoming });
});
const getCall = (req, res) => {
  cleanCalls();
  const c = calls.get(req.params.id);
  if (!c || (c.from !== req.user.id && c.to !== req.user.id)) {
    res.status(404).json({ error: "Llamada no encontrada." }); return null;
  }
  return c;
};
app.post("/api/calls/:id/answer", requireUser, async (req, res) => {
  const c = getCall(req, res); if (!c) return;
  if (c.to !== req.user.id) return res.status(403).json({ error: "Solo quien recibe puede contestar." });
  if (!req.body.answer?.sdp) return res.status(400).json({ error: "Falta la respuesta." });
  c.answer = req.body.answer; c.status = "active";
  res.json({ ok: true });
});
app.post("/api/calls/:id/ice", requireUser, async (req, res) => {
  const c = getCall(req, res); if (!c) return;
  const cand = req.body.candidate;
  if (cand) (c.from === req.user.id ? c.iceForCallee : c.iceForCaller).push(cand);
  res.json({ ok: true });
});
app.get("/api/calls/:id/state", requireUser, async (req, res) => {
  const c = getCall(req, res); if (!c) return;
  const mine = c.from === req.user.id;
  const ice = mine ? c.iceForCaller.splice(0) : c.iceForCallee.splice(0);
  res.json({ status: c.status, answer: mine ? c.answer : null, ice });
});
app.post("/api/calls/:id/end", requireUser, async (req, res) => {
  const c = getCall(req, res); if (!c) return;
  const action = clean(req.body.action, 20);
  c.status = action === "reject" && c.to === req.user.id ? "rejected"
    : action === "cancel" && c.from === req.user.id ? "cancelled" : "ended";
  res.json({ ok: true, status: c.status });
});

// ---------- Notificaciones, reportes, bloqueos ----------
app.get("/api/notifications", requireUser, async (req, res) => {
  const rows = (await q("SELECT * FROM notifications WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50", [req.user.id])).rows;
  res.json({ unread: rows.filter(n => !n.read_at).length, notifications: rows.map(n => ({ id: n.id, kind: n.kind, body: n.body, read: !!n.read_at, createdAt: n.created_at })) });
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

// ---------- Creadoras (comisión 21% Salvador / 79% creadora) ----------
const creatorView = (c, extra = {}) => ({ userId: c.user_id, name: c.name, city: c.city,
  photoMediaId: c.photo_media_id, profileVideoMediaId: c.profile_video_media_id || null, code: c.code, price: c.price_mxn, bio: c.bio || c.user_bio || "",
  verified: c.verification_status === "approved", status: c.verification_status,
  founder: !!c.is_founder, commissionPercent: c.is_founder ? 0 : 21,
  creatorPercent: c.is_founder ? 100 : 79, ...extra });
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
  const creatorUser = (await q("SELECT is_founder FROM users WHERE id=$1", [intent.creator_id])).rows[0];
  const { commission, net } = creatorUser?.is_founder
    ? { commission: 0, net: intent.amount_mxn } : splitMoney(intent.amount_mxn);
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
  await notify(intent.creator_id, "creator", `Nuevo pago de $${intent.amount_mxn}: tu parte es $${net} (${creatorUser?.is_founder ? "100%, sin comisión" : "79%"}).`);
  return true;
}
app.get("/api/creators", requireUser, async (req, res) => {
  const blocked = await blockedIds(req.user.id);
  const rows = (await q(`SELECT c.*, u.name, u.city, u.bio AS user_bio, u.photo_media_id, u.profile_video_media_id, u.is_founder,
      (cs.id IS NOT NULL) AS subscribed, cs.expires_at AS sub_until
    FROM creators c JOIN users u ON u.id=c.user_id
    LEFT JOIN creator_subscriptions cs ON cs.creator_id=c.user_id AND cs.subscriber_id=$1 AND cs.expires_at>now()
    WHERE c.verification_status='approved' AND u.suspended=FALSE AND c.user_id NOT IN ${notIn(blocked)}
    ORDER BY c.created_at DESC LIMIT 100`, [req.user.id])).rows;
  for (const c of rows)
    c.subscribers = (await q("SELECT COUNT(*)::int AS n FROM creator_subscriptions WHERE creator_id=$1 AND expires_at>now()", [c.user_id])).rows[0].n;
  res.json({ creators: rows.map(c => creatorView(c, { subscribed: !!c.subscribed, subUntil: c.sub_until, subscribers: c.subscribers })),
    commissionPercent: 21, creatorPercent: 79 });
});
app.get("/api/creators/me", requireUser, async (req, res) => {
  await ensureFounderCreator(req.user);
  const c = (await q(`SELECT c.*, u.name, u.city, u.bio AS user_bio, u.photo_media_id, u.profile_video_media_id, u.is_founder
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
    if (req.user.is_founder) {
      const c = await ensureFounderCreator(req.user);
      return res.json({ ok: true, status: "approved", code: c.code,
        message: "Tu cuenta de creador de fundador ya está activa y verificada, gratis y sin comisión." });
    }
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
  if (req.user.is_founder)
    return res.json({ ok: true, amount: 0, message: "Eres el fundador: tus ventas ya llegan a tu cuenta y son 100% para ti, sin comisión ni pago por pedir." });
  const clabe = clean(req.body.clabe, 18) || c.clabe;
  if (!/^\d{18}$/.test(clabe)) return res.status(400).json({ error: "Pon tu CLABE de 18 dígitos para pagarte." });
  const balance = await creatorBalance(req.user.id);
  if (balance.available <= 0) return res.status(400).json({ error: "Todavía no tienes saldo por cobrar." });
  const r = (await q(`INSERT INTO creator_payout_requests (creator_id,amount_mxn,clabe)
    VALUES ($1,$2,$3) RETURNING *`, [req.user.id, balance.available, clabe])).rows[0];
  await q("UPDATE creators SET clabe=$2 WHERE user_id=$1", [req.user.id, clabe]);
  res.json({ ok: true, amount: r.amount_mxn, message: `Pedido tu pago de $${r.amount_mxn} (tu 79%). Salvador te lo deposita a tu CLABE.` });
});
// Mensaje pagado (PPV): la creadora manda foto tapada; se destapa pagando.
app.post("/api/creators/me/ppv", requireUser, async (req, res) => {
  try {
    const c = (await q("SELECT * FROM creators WHERE user_id=$1 AND verification_status='approved'", [req.user.id])).rows[0];
    if (!c) return res.status(403).json({ error: "Verifica tu mayoría de edad como creadora primero." });
    const recipientId = Number(req.body.recipientId), price = Math.max(20, Math.min(5000, Number(req.body.price) || 99));
    if (!recipientId || recipientId === req.user.id) return res.status(400).json({ error: "Elige a quién se lo mandas." });
    const ppvRecipient = (await q("SELECT is_founder FROM users WHERE id=$1 AND suspended=FALSE", [recipientId])).rows[0];
    if (!ppvRecipient) return res.status(404).json({ error: "Usuario no encontrado." });
    if (ppvRecipient.is_founder && !(await canWriteToFounder(req.user.id, recipientId)))
      return res.status(403).json({ error: "Salvador solo recibe mensajes de quien él acepte como amigo o a quien él escriba primero." });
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
    return res.status(402).json({ error: "Se acabaron tus 15 perfiles de hoy. Premium ($69 los primeros 2 meses, después $119): sin límite.", price: priceFor(req.user).price });
  if (!premium && action === "super" && today.supers >= 1)
    return res.status(402).json({ error: "Tu Super Like de hoy ya se usó. Premium ($69 los primeros 2 meses, después $119): más Super Likes.", price: priceFor(req.user).price });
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
  if (!isPremium(req.user)) return res.status(402).json({ error: "Retroceder es Premium ($69 los primeros 2 meses, después $119).", price: priceFor(req.user).price });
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
      likes: rows.map(() => ({ blurred: true, label: "Alguien te dio like 🔒 Premium ($69 los primeros 2 meses, después $119) para ver quién" })) });
  const likes = [];
  for (const p of rows) likes.push({ ...(await datingProfileView(p, req.user, mine)), super: p.action === "super" });
  res.json({ count: rows.length, premium: true, likes });
});
app.post("/api/dating/boost", requireUser, async (req, res) => {
  if (!isPremium(req.user)) return res.status(402).json({ error: "Boost es Premium ($69 los primeros 2 meses, después $119).", price: priceFor(req.user).price });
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
    return res.status(402).json({ error: "Incógnito y pasaporte son Premium ($69 los primeros 2 meses, después $119).", price: priceFor(req.user).price });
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
    return res.status(402).json({ error: "Paga Premium ($69 los primeros 2 meses, después $119) para seguir viendo.", previewUsed: true, price: priceFor(req.user).price });
  await q("INSERT INTO dating_previews (user_id,media_id) VALUES ($1,$2) ON CONFLICT DO NOTHING", [req.user.id, mediaId]);
  res.json({ ok: true, mediaId, previewSeconds: 1 });
});
// En Citas/Swingers el match es la aceptación; si el fundador escribió
// primero, esa persona sí puede responderle aunque no haya match.
async function founderWroteFirst(table, founderId, userId) {
  const r = await q(`SELECT 1 FROM ${table} WHERE sender_id=$1 AND recipient_id=$2 LIMIT 1`,
    [founderId, userId]);
  return r.rows.length > 0;
}
async function datingCanChat(user, id) {
  if (user.is_founder) return true;
  if (await datingMatch(user.id, id)) return true;
  const rec = (await q("SELECT is_founder FROM users WHERE id=$1", [id])).rows[0];
  return !!rec?.is_founder && founderWroteFirst("dating_messages", id, user.id);
}
async function swingCanChat(user, id) {
  if (user.is_founder) return true;
  if (await swingMatch(user.id, id)) return true;
  const rec = (await q("SELECT is_founder FROM users WHERE id=$1", [id])).rows[0];
  return !!rec?.is_founder && founderWroteFirst("swing_messages", id, user.id);
}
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
  if (!(await datingCanChat(req.user, id)))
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
    if (!(await datingCanChat(req.user, id)))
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
    return res.status(402).json({ error: "Filtros completos son Premium ($69 los primeros 2 meses, después $119).", price: priceFor(req.user).price });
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
      return res.status(402).json({ error: "Se acabaron tus 15 me gusta de hoy. Premium ($69 los primeros 2 meses, después $119): sin límite.", price: priceFor(req.user).price });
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
      likes: rows.map(() => ({ blurred: true, label: "Alguien te dio like 🔒 Premium ($69 los primeros 2 meses, después $119) para ver quién" })) });
  const likes = [];
  for (const p of rows) likes.push(await swingProfileView(p, req.user, mine));
  res.json({ count: rows.length, premium: true, likes });
});
app.post("/api/swing/boost", requireUser, async (req, res) => {
  if (!isPremium(req.user)) return res.status(402).json({ error: "Boost es Premium ($69 los primeros 2 meses, después $119).", price: priceFor(req.user).price });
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
  if (!(await swingCanChat(req.user, id)))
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
    if (!(await swingCanChat(req.user, id)))
      return res.status(403).json({ error: "Solo pueden chatear si hay match." });
    const blocked = await blockedIds(req.user.id);
    if (blocked.includes(id)) return res.status(403).json({ error: "No puedes escribir a esta persona." });
    if (req.body.dataUrl && !isPremium(req.user))
      return res.status(402).json({ error: "Mandar fotos en el chat es Premium ($69 los primeros 2 meses, después $119). El texto es gratis.", price: priceFor(req.user).price });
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

// ---------- Premium ($69 los primeros 2 meses, después $119) (tarjeta $129 / transferencia $119, concepto «plaza») ----------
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

// Revisión SPEI en Gmail: concepto exacto «plaza», monto $69 (primeros 2 meses) o $119.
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
    const amountMatch = hay.match(/\$?\s?(69|119)(?:\.00)?\b/);
    if (!amountMatch) continue;
    const paidAmount = Number(amountMatch[1]);
    // Atribución: correo del pagador si aparece; si no, único Premium esperando no se adivina:
    // se registra el pago y el fundador lo ve en su panel.
    const emailMatch = hay.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/);
    const payer = emailMatch ? (await q("SELECT * FROM users WHERE email=$1", [emailMatch[0]])).rows[0] : null;
    if (payer && priceFor(payer).price !== paidAmount) continue; // monto según su mes: 69 promo / 119 normal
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
// 📣 Mensaje a todos: solo el fundador. Llega a cada usuario registrado
// como aviso (+ push si hay llaves) y como mensaje en su chat con él.
// No abre respuesta: solo le escribe quien él acepte o a quien él
// escriba directamente.
app.post("/api/admin/broadcast", requireUser, requireFounder, async (req, res) => {
  const body = clean(req.body.body, 2000);
  if (!body) return res.status(400).json({ error: "Escribe el mensaje para todos." });
  const blocked = await blockedIds(req.user.id);
  const rows = (await q(`SELECT id FROM users WHERE id<>$1 AND suspended=FALSE
    AND id NOT IN ${notIn(blocked)} ORDER BY id`, [req.user.id])).rows;
  for (const r of rows) {
    await q("INSERT INTO messages (sender_id,recipient_id,body,broadcast) VALUES ($1,$2,$3,TRUE)",
      [req.user.id, r.id, body]);
    await notify(r.id, "broadcast", `📣 ${req.user.name}: ${body}`, "messages");
  }
  res.json({ ok: true, sent: rows.length, total: rows.length,
    message: `Mensaje enviado a ${rows.length} usuario(s).` });
});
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
    ? "Tu verificación quedó aprobada. Ya puedes publicar para tus suscriptores. Tu parte: 79% de cada pago."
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
  "Premium: 1 día gratis al registrarte (una sola vez por cuenta, sin tarjeta). Después $69 MXN al mes los primeros 2 meses y $119 al mes en adelante, por transferencia (concepto «plaza») o tarjeta con comisión incluida ($76 promo / $129 normal). Al vencer sin pago, se corta de inmediato.",
  "Creadoras: verifican su mayoría de edad con identificación y selfie (solo las ve el fundador). Cada suscripción y mensaje pagado se reparte 79% para la creadora y 21% para La Plaza. Los pagos llegan a La Plaza por transferencia y a cada creadora se le deposita su 79% a su CLABE.",
  "Swingers: parejas, chicas unicornio, chicos y cornudos conociéndose entre adultos. Regla de oro: todo con consentimiento de todas las partes; un «no» es no, sin discusión. Respeta los límites y reglas que cada perfil escribe.",
  "En Swingers y Citas es conocer gente, no contratar: prohibidos los servicios sexuales pagados y los anuncios de prostitución. Quien ofrezca o pida eso pierde su cuenta.",
] }));

// ---------- PWA + estáticos ----------
const ICONS = { 192: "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", 512: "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i9ZUPjdVtKaLI4fy6YP59P585mCeuXKHY54AUDIT49nHXjfV7ymgCur9HgCA/hAAgKAEACAoAQAISgAAghIAgKAEACAoAQAISgAAghIAgKAEACAoAQAISgAAghIAgKAEACAoAQAISgAAghIAgKAEACAoAQAISgAAghIAgKAEACAoAQAISgAAghIAgKAEACAoAQAISgAAghIAgKAEACAoAQAISgAAghIAgKAEACAoAQAISgAAghIAgKAEACAoAQAISgAAghIAgKAEACAoAQAISgAAghIAgKAEACAoAQAISgAAghIAgKAEACAoAQAISgAAghIAgKAEACAoAQAISgAAghIAgKAEACAoAQAISgAAghIAgKAEACAoAQAISgAAghIAgKAEACAoAQAISgAAghIAgKAEACAoAQAISgAAghIAgKBqV1042e8ZAOgDRwAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAEJQAAQQkAQFACABCUAAAE9b9c16HFuUG26wAAAABJRU5ErkJggg==", 180: "iVBORw0KGgoAAAANSUhEUgAAALQAAAC0CAIAAACyr5FlAAAFg0lEQVR4nO3dW4hUdQDH8f+Z+8zu7G5Wgleyh1jLjPShkJUkCSMqgiIysYh8kyB6qIcWgwgrokdfgqgHhU0IzPRBKgoVKsytNdGQ0jVdi7XZRmfGuZ1LDz7kgz/XOWduZ/b7ed3dOf85fPnPf875z6w1uiZngOuJdHoA6F7EAYk4IBEHJOKARByQiAMScUAiDkjEAYk4IBEHJOKARByQiAMScUAiDkjEAYk4IBEHJOKARByQiAMScUAiDkjEAYk4IBEHJOKARByQiAMScUAiDkjEAYk4IBEHJOKARByQiAMScUAiDkjEAYk4IBEHJOKARByQiAMScUAiDkixTg/Ap5HnUxu2Zlp6CNc1ds1zaqZe8Up5rzDjFnPuzJQ7fca5eMbJnXc8r6XH77ywxtEGkYhJpCyTMukBa2C+WWCi1/60XPDOTtQnf7ZPHKz9e8Ht1CBbijh8Smet4ZHE8Eji0VcyUyftiQO18f3V6pWemkyIowkWLY8tWh57eEv6yBfVw7vKVy71SCIsSJsm1W+t3ZR69bOhB55ORXrivPbEk+gm6az1+GuZl3cMDMwP/bkN/RPoTktXxrZ+Onjn6ninBxIIcbRKZtDa/GF2eCTR6YH4RxwtFIubjdv773owrPMHcbRWJGqefbt//rLo7L/afYij5ZJ91nPv9MdCOH0QRzvcfkd03UvpTo+iYcTRJiOb0kMLQna2Qzbc8IrGzEObQzZ5zMXL5+8/mS/mbnSrLJ6y0lkrM2gtGo4tuTe2fG0iM2gFP+79jyW//uhKKR+ai+vMHNdRr3iXL7p//+4c3Vfd827pg6fye94rFW7Y082Ixs2K9cmmjLA9iGN2ds07+mV1xwuXTv1QD/hQKx8J0zUx4rhZpby36/XCH0cC9bH4nlgy04RXqPYgjga4jhkbLV6a9v/6EomYJStCs84jjsZUit53n5SDPMLiu4mjd43vrwbZzjNvcWjOeWgG2j1cx5w+6n/lMW9haO6zEIcfk7/Yvv+2bx4L0p5W+Mf/mjSRIo6eVsr7jyNOHL3NmhunbW48y2brG/R/3upl7q30tOxt/s9brUIcPW3ZKv8Xsoo54uhd0bhZtsr/pr+ZC04TB9NSxNGw1U8k01n/7zhmpkLzqWviaEw6a617MdCGrvMn/F9AazPiaEA0ZjZu7w+yGnVdc+54aOIIzR3Cjuu7JfLMtr4gqw1jzLnjdi08b2WJY3bxpHXfhsT6Len+W4NOtMe+qjZlSO1BHNcRT1qprNU3ZC0cji1t3gZjp26Of1ML/jhtMxfjeGPvUEeOG3AjSPuxIG0TxzYHdwbaQtZ+xNEmh3eV83+F5grHVcTRDhfPOgF3nnYEcbRcteSNvVm0g37kpQOIo7Vcx+x+qzh9JjT3U65FHC1k183YaPHU9yGcNIwxc/OtbHuUL3tjo8Ug+9Q7jjha4s9f7d3bAn02rhsQR5OVC963H5d//LzihjsMY4ijiSpF76e91UM7e+frrYmjCaZ+sycO1Mb38cX4MMYYUyl6kxP25Hj95KFaiDZ3NYQ4JNc1Ts2z68aueqW8V8y5hRl3ZsqdPu1MX/1nPL2ZxP/mYhyzficYruIiGCTigEQckIgDEnFAIg5IxAGJOCARByTigEQckIgDEnFAIg5IxAGJOCARByTigEQckIgDEnFAIg5IxAGJOCARByRrdE2u02NAl2LmgEQckIgDEnFAIg5IxAGJOCARByTigEQckIgDEnFAIg5IxAGJOCARByTigEQckIgDEnFAIg5IxAGJOCARByTigEQckIgDEnFAIg5IxAGJOCARByTigEQckIgDEnFAIg5IxAGJOCARByTigEQckIgDEnFAIg5IxAGJOCARByTigEQckIgDEnFAIg5I/wFQKl0bEyVIIQAAAABJRU5ErkJggg==" };
app.get("/icon-:size.png", (req, res) => {
  const b64 = ICONS[req.params.size]; if (!b64) return res.status(404).end();
  res.setHeader("Content-Type", "image/png"); res.setHeader("Cache-Control", "public, max-age=604800");
  res.send(Buffer.from(b64, "base64"));
});
app.get("/manifest.webmanifest", (_req, res) => res.json({
  name: "La Plaza", short_name: "La Plaza", start_url: "/", scope: "/", display: "standalone",
  background_color: "#0f1115", theme_color: "#7c3aed", lang: "es", dir: "ltr",
  description: "La red social de los adultos: muro, citas, swingers y creadoras. Solo 18+.",
  icons: [{ src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
          { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
          { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" }] }));
const publicDir = path.join(__dirname, "..", "public");
if (existsSync(publicDir)) app.use(express.static(publicDir));
app.get("*", (_req, res) => res.sendFile(path.join(publicDir, "index.html")));

app.listen(PORT, () => console.log(`La Plaza en ${BASE} (puerto ${PORT})`));
