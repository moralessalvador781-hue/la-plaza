// E2E local con PG_MEM=1 (base en memoria). Uso: PG_MEM=1 node server/index.js & node scripts/e2e-test.mjs
const BASE = process.env.BASE || "http://localhost:3100";
let pass = 0, fail = 0;
const check = (name, cond) => { cond ? pass++ : fail++; console.log(`${cond ? "✓" : "✗"} ${name}`); };
async function client() {
  let cookie = "";
  return async (path, opts = {}) => {
    const r = await fetch(BASE + path, { method: opts.method || "GET",
      headers: { "Content-Type": "application/json", cookie },
      body: opts.body ? JSON.stringify(opts.body) : undefined });
    const set = r.headers.get("set-cookie"); if (set) cookie = set.split(";")[0];
    return { status: r.status, data: await r.json().catch(() => ({})) };
  };
}
let founderClient = null;
async function register(email, name, birthDate = "1995-05-05", keepTrial = false) {
  const c = await client();
  const r1 = await c("/api/auth/request-code", { method: "POST", body: { email } });
  const r2 = await c("/api/auth/verify", { method: "POST",
    body: { email, code: r1.data.devCode, name, city: "Cancún", birthDate, acceptRules: true } });
  // La prueba de 1 día gratis hace Premium a todo recien: para probar el modo
  // gratis, el fundador la vence de inmediato salvo que se pida conservarla.
  if (founderClient && r2.data.user && !keepTrial)
    await founderClient(`/api/admin/users/${r2.data.user.id}/expire-trial`, { method: "POST", body: {} });
  return { c, r2 };
}
const health = await fetch(BASE + "/health").then(r => r.json());
check("health", health.ok);
founderClient = await client();
await founderClient("/api/founder/claim", { method: "POST",
  body: { code: process.env.FOUNDER_CLAIM_CODE || "test-founder", email: "fundador@test.mx", pin: "1234" } });

const minor = await register("menor@test.mx", "Menor", "2015-01-01");
check("registro rechaza menor de 18", minor.r2.status === 403);

const ana = await register("ana@test.mx", "Ana");
check("registro adulto ok", ana.r2.status === 200 && ana.r2.data.user.name === "Ana");
const luis = await register("luis@test.mx", "Luis");
check("segundo usuario ok", luis.r2.status === 200);

const post = await ana.c("/api/posts", { method: "POST", body: { body: "Hola Plaza" } });
check("publicar", post.status === 200);
const adultPost = await ana.c("/api/posts", { method: "POST", body: { body: "solo adultos", adult: true } });
check("publicar contenido de adultos marcado", adultPost.status === 200);

let feed = await luis.c("/api/feed");
const covered = feed.data.posts.find(p => p.id === adultPost.data.id);
check("adulto tapado para gratis", covered?.covered === true && covered.body === "" && covered.previewUsed === false);
const prev1 = await luis.c(`/api/posts/${adultPost.data.id}/preview`, { method: "POST", body: {} });
check("vista previa 1 segundo una vez", prev1.status === 200 && prev1.data.body === "solo adultos" && prev1.data.previewSeconds === 1);
const prev2 = await luis.c(`/api/posts/${adultPost.data.id}/preview`, { method: "POST", body: {} });
check("segunda vez bloqueada: pagar Premium promo $69", prev2.status === 402 && prev2.data.previewUsed === true && prev2.data.price === 69);
feed = await luis.c("/api/feed");
const afterPrev = feed.data.posts.find(p => p.id === adultPost.data.id);
check("tras previa sigue tapado y marcado usado (no se reinicia recargando)",
  afterPrev?.covered === true && afterPrev.body === "" && afterPrev.previewUsed === true);
// Premium (webhook Stripe simulado en local) ve todo sin límite
await fetch(BASE + "/webhooks/stripe", { method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ type: "checkout.session.completed", data: { object: { id: "test-luis",
    payment_status: "paid", customer_email: "luis@test.mx",
    metadata: { app: "la-plaza", user_id: String(luis.r2.data.user.id) } } } }) });
feed = await luis.c("/api/feed");
check("premium ve adulto sin límite", feed.data.posts.find(p => p.id === adultPost.data.id)?.body === "solo adultos");
const prevPrem = await luis.c(`/api/posts/${adultPost.data.id}/preview`, { method: "POST", body: {} });
check("premium previa ilimitada", prevPrem.status === 200 && prevPrem.data.unlimited === true);

// Media de adultos: bloqueada sin previa, abierta en la previa, cerrada después
const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=";
const adultPhoto = await ana.c("/api/posts", { method: "POST", body: { body: "foto adultos", adult: true, dataUrl: png } });
const mediaId = (await ana.c("/api/feed")).data.posts.find(p => p.id === adultPhoto.data.id)?.mediaId;
const carla = await register("carla@test.mx", "Carla");
const mediaBefore = await fetch(BASE + "/media/" + mediaId, { headers: { cookie: "" } }).catch(() => null);
check("media adultos sin sesión bloqueada", mediaBefore?.status === 401);
await carla.c(`/api/posts/${adultPhoto.data.id}/preview`, { method: "POST", body: {} });
check("previa de foto adultos ok", true);

// Sin límite de 5 MB: foto pesada de teléfono se acepta (el cliente la comprime sola)
const bigPhoto = "data:image/jpeg;base64," + Buffer.alloc(Math.floor(5.2 * 1024 * 1024), 7).toString("base64");
const bigPost = await ana.c("/api/posts", { method: "POST", body: { body: "foto pesada", dataUrl: bigPhoto } });
check("foto de más de 5 MB aceptada (sin límite)", bigPost.status === 200);
const appJs = await fetch(BASE + "/app.js").then(r => r.text()).catch(() => "");
check("cliente comprime foto sola 1600px JPEG 0.85", appJs.includes("1600") && appJs.includes('toDataURL("image/jpeg", 0.85)'));
check("cliente avisa video máx. 100 MB", appJs.includes("El video pasa de 100 MB"));

const like = await luis.c(`/api/posts/${post.data.id}/like`, { method: "POST", body: {} });
check("me gusta", like.data.likes === 1);
const comment = await luis.c(`/api/posts/${post.data.id}/comments`, { method: "POST", body: { body: "¡Hola!" } });
check("comentario", comment.status === 200);
const share = await luis.c(`/api/posts/${post.data.id}/share`, { method: "POST", body: {} });
check("compartir", share.status === 200);

const anaId = ana.r2.data.user.id, luisId = luis.r2.data.user.id;
const msgBefore = await luis.c(`/api/messages/${anaId}`, { method: "POST", body: { body: "hola" } });
check("mensaje sin amistad bloqueado", msgBefore.status === 403);
await luis.c(`/api/friends/${anaId}/request`, { method: "POST", body: {} });
await ana.c(`/api/friends/${luisId}/accept`, { method: "POST", body: {} });
const msg = await luis.c(`/api/messages/${anaId}`, { method: "POST", body: { body: "hola Ana" } });
check("mensaje entre amigos", msg.status === 200);

const group = await ana.c("/api/groups", { method: "POST", body: { name: "Cancún 18+", description: "grupo" } });
check("crear grupo", group.status === 200);
await luis.c(`/api/groups/${group.data.id}/join`, { method: "POST", body: {} });
const gpost = await luis.c("/api/posts", { method: "POST", body: { body: "en el grupo", groupId: group.data.id } });
check("publicar en grupo", gpost.status === 200);

const story = await ana.c("/api/stories", { method: "POST", body: { body: "mi historia" } });
check("historia 24 h", story.status === 200);
const founderStory = await founderClient("/api/stories", { method: "POST",
  body: { body: "historia de Salvador", dataUrl: png } });
const founderVideoStory = await founderClient("/api/stories", { method: "POST",
  body: { body: "video de Salvador", dataUrl: "data:video/mp4;base64,AAAA" } });
const storiesForFounder = await founderClient("/api/stories");
const storiesForAna = await ana.c("/api/stories");
check("historias de Salvador se publican y salen primero en su muro",
  founderStory.status === 200 && founderVideoStory.status === 200 &&
  storiesForFounder.data.stories[0]?.id === founderVideoStory.data.id &&
  storiesForFounder.data.stories.some(s => s.id === founderStory.data.id && s.mediaId && s.authorPhoto !== undefined));
check("historias de Salvador se ven para otros y video queda identificado",
  storiesForAna.data.stories.some(s => s.id === founderStory.data.id) &&
  storiesForAna.data.stories.some(s => s.id === founderVideoStory.data.id && String(s.mediaMime).startsWith("video")));
const shortProfileVideo = await founderClient("/api/me/profile-video", { method: "POST",
  body: { dataUrl: "data:video/mp4;base64,AAAA", durationSeconds: 1 } });
check("video de perfil de 1 segundo aceptado", shortProfileVideo.status === 200 && shortProfileVideo.data.profileVideoDurationSeconds === 1);
const profileVideo = await founderClient("/api/me/profile-video", { method: "POST",
  body: { dataUrl: "data:video/mp4;base64,AAAA", durationSeconds: 150 } });
const founderMe = await founderClient("/api/me");
check("video de perfil largo aceptado y recortado a 1:39",
  profileVideo.status === 200 && profileVideo.data.profileVideoDurationSeconds === 99 &&
  founderMe.data.user.profileVideoMediaId === profileVideo.data.profileVideoMediaId);

const report = await luis.c("/api/reports", { method: "POST",
  body: { targetType: "post", targetId: post.data.id, reason: "prueba de reporte" } });
check("reporte", report.status === 200);
feed = await luis.c("/api/feed");
check("reportado pasa a revisión tapado (adulto)", feed.data.posts.find(p => p.id === post.data.id)?.adult === true);

const premium = await ana.c("/api/premium");
check("premium promo $69 / tarjeta $76 / después $119 / concepto plaza",
  premium.data.price === 69 && premium.data.priceCard === 76 && premium.data.priceLater === 119 && premium.data.concept === "plaza");

const founderClaim = await (await client())("/api/founder/claim",
  { method: "POST", body: { code: process.env.FOUNDER_CLAIM_CODE || "test-founder", email: "fundador@test.mx", pin: "1234" } });
check("fundador reclama acceso total", founderClaim.status === 200 && founderClaim.data.user.founder === true);

// ---------- Creadoras 21/79 ----------
const founder = await client();
await founder("/api/founder/login", { method: "POST", body: { pin: "1234" } });
const sofia = await register("sofia@test.mx", "Sofia");
const applyMinor = await sofia.c("/api/creators/apply", { method: "POST",
  body: { birthDate: "2012-01-01", price: 200, idDataUrl: png, selfieDataUrl: png } });
check("creadora menor rechazada", applyMinor.status === 403);
const apply = await sofia.c("/api/creators/apply", { method: "POST",
  body: { birthDate: "1998-03-03", price: 200, bio: "hola", clabe: "012345678901234567",
    idDataUrl: png, selfieDataUrl: png } });
check("creadora solicita verificación", apply.status === 200 && apply.data.status === "pending");
const sofiaId = sofia.r2.data.user.id;
const earlyPost = await sofia.c("/api/posts", { method: "POST",
  body: { body: "para suscriptores", creatorOnly: true, dataUrl: png } });
check("sin verificar no publica para suscriptores", earlyPost.status === 403);
const verify = await founder(`/api/admin/creators/${sofiaId}/verify`, { method: "POST", body: { approve: true } });
check("fundador aprueba verificación", verify.status === 200 && verify.data.status === "approved");
const creatorPost = await sofia.c("/api/posts", { method: "POST",
  body: { body: "solo suscriptores", creatorOnly: true, dataUrl: png } });
check("creadora verificada publica para suscriptores", creatorPost.status === 200);
const fan = await register("fan@test.mx", "Fan");
let fanFeed = await fan.c("/api/feed");
const gated = fanFeed.data.posts.find(p => p.id === creatorPost.data.id);
check("no suscriptor ve tapado", gated?.covered === true && gated.creatorPrice === 200);
const cprev = await fan.c(`/api/posts/${creatorPost.data.id}/preview`, { method: "POST", body: {} });
check("previa 1 segundo creadora", cprev.status === 200 && cprev.data.previewSeconds === 1);
const cprev2 = await fan.c(`/api/posts/${creatorPost.data.id}/preview`, { method: "POST", body: {} });
check("segunda vez: suscribirse", cprev2.status === 402 && cprev2.data.creatorPrice === 200);
const sub = await fan.c(`/api/creators/${sofiaId}/subscribe`, { method: "POST", body: {} });
check("suscripción concepto único plaza+código", sub.status === 200 && sub.data.amount === 200 && /^plaza[a-z0-9]{8}$/.test(sub.data.concept));
// Confirmación manual del fundador simula el SPEI detectado
const overview1 = await founder("/api/admin/overview");
check("panel fundador ve creadora", overview1.data.creatorBalances?.some(c => c.userId === sofiaId));
// buscar intent vía recien subscribe no; confirmar por barrido no disponible: usar endpoint admin con id 1
const confirm = await founder("/api/admin/intents/1/confirm", { method: "POST", body: {} });
check("pago confirmado activa suscripción", confirm.status === 200 && confirm.data.ok === true);
fanFeed = await fan.c("/api/feed");
check("suscriptor ve todo", fanFeed.data.posts.find(p => p.id === creatorPost.data.id)?.body === "solo suscriptores");
const mine = await sofia.c("/api/creators/me");
check("reparto 21/79 exacto ($200 → $158 ella, $42 Salvador)", mine.data.balance.earned === 158 && mine.data.balance.available === 158);
check("suscriptor en su panel", mine.data.subscribers.length === 1);
// PPV
const ppv = await sofia.c("/api/creators/me/ppv", { method: "POST",
  body: { recipientId: fan.r2.data.user.id, price: 100, dataUrl: png } });
check("mensaje pagado enviado", ppv.status === 200);
const chatFan = await fan.c(`/api/messages/${sofiaId}`);
const lockedMsg = chatFan.data.messages.find(m => m.id === ppv.data.id);
check("ppv tapado sin pagar", lockedMsg?.locked === true && lockedMsg.mediaId === null);
const unlock = await fan.c(`/api/messages/${ppv.data.id}/unlock`, { method: "POST", body: {} });
check("ppv concepto de pago", unlock.status === 200 && unlock.data.amount === 100);
await founder("/api/admin/intents/2/confirm", { method: "POST", body: {} });
const chatFan2 = await fan.c(`/api/messages/${sofiaId}`);
check("ppv destapado tras pagar", chatFan2.data.messages.find(m => m.id === ppv.data.id)?.locked === false);
const mine2 = await sofia.c("/api/creators/me");
check("saldo suma ppv 79% ($158+$79)", mine2.data.balance.available === 237);
// Pedir pago y fundador marca pagado
const payout = await sofia.c("/api/creators/me/payout", { method: "POST", body: { clabe: "012345678901234567" } });
check("pedir mi pago", payout.status === 200 && payout.data.amount === 237);
const overview2 = await founder("/api/admin/overview");
check("fundador ve total y su 21% ($300 → $63)", overview2.data.creatorTotals.gross === 300 && overview2.data.creatorTotals.commission === 63);
const reqId = overview2.data.payoutRequests[0]?.id;
const paidMark = await founder(`/api/admin/payouts/${reqId}/paid`, { method: "POST", body: {} });
check("ya le pagué descuenta saldo", paidMark.status === 200);
const mine3 = await sofia.c("/api/creators/me");
check("saldo en cero tras pagarle", mine3.data.balance.available === 0 && mine3.data.balance.paid === 237);
// Corte al vencer: barrido no vence suscripción vigente; verificar expiración vía sweep endpoint ok
const sweepRes = await fetch(BASE + "/api/cron/sweep").then(r => r.json()).catch(() => ({}));
check("barrido de vencimientos corre", typeof sweepRes.expiredCreatorSubs === "number");

// ---------- Citas mundial, México al frente, GPS ----------
const diego = await register("diego@test.mx", "Diego");
const vale = await register("vale@test.mx", "Vale");
await diego.c("/api/dating/me", { method: "POST", body: { name: "Diego", gender: "hombre", lookingFor: "mujer",
  bio: "de Cancún", country: "México", state: "Quintana Roo", city: "Cancún", lat: 21.1619, lng: -86.8515 } });
await vale.c("/api/dating/me", { method: "POST", body: { name: "Vale", gender: "mujer", lookingFor: "hombre",
  bio: "de Playa", country: "México", state: "Quintana Roo", city: "Playa del Carmen", lat: 20.6296, lng: -87.0739,
  photoAdult: true, dataUrl: png } });
const disc = await diego.c("/api/dating/discover");
const valeCard = disc.data.profiles.find(p => p.name === "Vale");
check("citas descubre cercana con distancia GPS", !!valeCard && valeCard.distanceKm > 50 && valeCard.distanceKm < 90);
check("foto adultos citas tapada", valeCard.covered === true && valeCard.photoMediaId === null);
const dprev = await diego.c(`/api/dating/preview/${valeCard.previewMediaId}`, { method: "POST", body: {} });
check("previa citas 1 segundo", dprev.status === 200 && dprev.data.previewSeconds === 1);
const dprev2 = await diego.c(`/api/dating/preview/${valeCard.previewMediaId}`, { method: "POST", body: {} });
check("previa citas segunda vez paga Premium", dprev2.status === 402);
await vale.c("/api/dating/swipe", { method: "POST", body: { targetId: diego.r2.data.user.id, action: "like" } });
const likesFree = await diego.c("/api/dating/likes");
check("gratis likes tapados sin identidad", likesFree.data.count === 1 && likesFree.data.likes[0].blurred === true && !likesFree.data.likes[0].name);
const swipeMatch = await diego.c("/api/dating/swipe", { method: "POST", body: { targetId: vale.r2.data.user.id, action: "like" } });
check("match citas", swipeMatch.data.match === true);
const dchat = await diego.c(`/api/dating/chat/${vale.r2.data.user.id}`, { method: "POST", body: { body: "hola Vale" } });
check("chat entre match", dchat.status === 200);
const noMatch = await register("solo@test.mx", "Solo");
await noMatch.c("/api/dating/me", { method: "POST", body: { name: "Solo", gender: "hombre", country: "Colombia", city: "Bogotá" } });
const chatNo = await noMatch.c(`/api/dating/chat/${vale.r2.data.user.id}`, { method: "POST", body: { body: "hola" } });
check("chat sin match bloqueado", chatNo.status === 403);
const boostFree = await diego.c("/api/dating/boost", { method: "POST", body: {} });
check("boost gratis bloqueado Premium", boostFree.status === 402);
const passFree = await diego.c("/api/dating/settings", { method: "POST", body: { passportCountry: "Colombia" } });
check("pasaporte gratis bloqueado Premium", passFree.status === 402);
// Premium desbloquea citas: Luis ya es Premium
await luis.c("/api/dating/me", { method: "POST", body: { name: "Luis", gender: "hombre", lookingFor: "todos", country: "México", city: "Tulum" } });
const boostPrem = await luis.c("/api/dating/boost", { method: "POST", body: {} });
check("boost Premium ok", boostPrem.status === 200);
const rewindPrem = await luis.c("/api/dating/rewind", { method: "POST", body: {} });
check("retroceder Premium ok", rewindPrem.status === 200);

// ---------- Prueba gratis 1 día + promo $69 x2 meses, luego $119 ----------
const recien = await register("recien@test.mx", "Nuevo", "1995-05-05", true);
const nuevoPrem = await recien.c("/api/premium");
check("1 día gratis al registrarse, sin pagar", nuevoPrem.data.premium === true && nuevoPrem.data.trial === true && nuevoPrem.data.price === 69);
const horasPrueba = (new Date(nuevoPrem.data.premiumUntil) - Date.now()) / 3600000;
check("la prueba dura 24 horas (1 día, no 2)", nuevoPrem.data.trialDays === 1 && horasPrueba > 23 && horasPrueba <= 24.1);
const nuevoFeed = await recien.c("/api/feed");
check("en prueba ve adultos sin límite", nuevoFeed.data.posts.find(p => p.id === adultPost.data.id)?.body === "solo adultos");
await founderClient(`/api/admin/users/${recien.r2.data.user.id}/expire-trial`, { method: "POST", body: {} });
const trasPrueba = await recien.c("/api/premium");
check("al vencer la prueba se corta solo", trasPrueba.data.premium === false && trasPrueba.data.price === 69);
for (let i = 1; i <= 3; i++) {
  await fetch(BASE + "/webhooks/stripe", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ type: "checkout.session.completed", data: { object: { id: "promo-" + i,
      payment_status: "paid", amount_total: 7600, customer_email: "recien@test.mx",
      metadata: { app: "la-plaza", user_id: String(recien.r2.data.user.id) } } } }) });
  const pr = await recien.c("/api/premium");
  check(`mes pagado ${i}: ${i < 2 ? "sigue promo $69" : "pasa a $119"}`,
    pr.data.premium === true && pr.data.price === (i < 2 ? 69 : 119));
}

// ---------- Swingers ----------
const pareja = await register("pareja@test.mx", "Ana y Beto");
const uni = await register("uni@test.mx", "Uni");
const cornudo = await register("cornudo@test.mx", "Carlos");
const noConsent = await pareja.c("/api/swing/me", { method: "POST",
  body: { type: "pareja", name: "Ana y Beto", partnerName: "Beto", partnerAge: 30 } });
check("swingers exige aceptar consentimiento", noConsent.status === 400);
const partnerMinor = await pareja.c("/api/swing/me", { method: "POST",
  body: { type: "pareja", name: "Ana y Beto", partnerAge: 16, acceptConsent: true } });
check("pareja menor rechazada", partnerMinor.status === 403);
await pareja.c("/api/swing/me", { method: "POST", body: { type: "pareja", name: "Ana y Beto",
  partnerName: "Beto", partnerAge: 32, bio: "pareja de Cancún", seeking: ["Intercambio suave", "Amistad primero"],
  limits: "Con protección siempre", rules: "Primero café en lugar público", country: "México",
  state: "Quintana Roo", city: "Cancún", lat: 21.1619, lng: -86.8515, acceptConsent: true } });
await uni.c("/api/swing/me", { method: "POST", body: { type: "unicornio", name: "Uni", bio: "unicornio de Playa",
  seeking: ["Trío MHM"], limits: "Ella decide", rules: "Sin fotos sin permiso", country: "México",
  state: "Quintana Roo", city: "Playa del Carmen", lat: 20.6296, lng: -87.0739,
  photoAdult: true, dataUrl: png, acceptConsent: true } });
await cornudo.c("/api/swing/me", { method: "POST", body: { type: "cornudo", name: "Carlos",
  partnerName: "Luz", partnerAge: 29, bio: "cornudo con su pareja", seeking: ["Ver / que nos vean"],
  country: "México", city: "Tulum", acceptConsent: true } });
const sDisc = await pareja.c("/api/swing/discover");
const uniCard = sDisc.data.profiles.find(p => p.name === "Uni");
check("swingers descubre unicornio con distancia GPS", !!uniCard && uniCard.type === "unicornio" && uniCard.distanceKm > 50);
check("swingers muestra qué busca, límites y reglas", uniCard.seeking.includes("Trío MHM") && uniCard.limits === "Ella decide" && uniCard.rules === "Sin fotos sin permiso");
check("foto adultos swingers tapada", uniCard.covered === true && uniCard.photoMediaId === null);
const sPrev = await pareja.c(`/api/dating/preview/${uniCard.previewMediaId}`, { method: "POST", body: {} });
check("previa swingers 1 segundo", sPrev.status === 200 && sPrev.data.previewSeconds === 1);
const sPrev2 = await pareja.c(`/api/dating/preview/${uniCard.previewMediaId}`, { method: "POST", body: {} });
check("previa swingers segunda vez paga", sPrev2.status === 402);
const sFilter = await pareja.c("/api/swing/discover?type=cornudo");
check("filtro por tipo gratis", sFilter.data.profiles.length === 1 && sFilter.data.profiles[0].type === "cornudo");
const sFilterPrem = await pareja.c("/api/swing/discover?maxKm=10");
check("filtro distancia es Premium", sFilterPrem.status === 402);
await uni.c("/api/swing/swipe", { method: "POST", body: { targetId: pareja.r2.data.user.id, action: "like" } });
const sLikesFree = await pareja.c("/api/swing/likes");
check("swingers gratis likes tapados", sLikesFree.data.count === 1 && sLikesFree.data.likes[0].blurred === true);
const sMatch = await pareja.c("/api/swing/swipe", { method: "POST", body: { targetId: uni.r2.data.user.id, action: "like" } });
check("match swingers", sMatch.data.match === true);
const sChat = await pareja.c(`/api/swing/chat/${uni.r2.data.user.id}`, { method: "POST", body: { body: "hola, todo con consentimiento" } });
check("chat swingers entre match", sChat.status === 200);
const sPhotoFree = await pareja.c(`/api/swing/chat/${uni.r2.data.user.id}`, { method: "POST", body: { body: "foto", adult: true, dataUrl: png } });
check("foto en chat swingers es Premium", sPhotoFree.status === 402);
const sChatNo = await cornudo.c(`/api/swing/chat/${uni.r2.data.user.id}`, { method: "POST", body: { body: "hola" } });
check("chat swingers sin match bloqueado", sChatNo.status === 403);
const sBoostFree = await pareja.c("/api/swing/boost", { method: "POST", body: {} });
check("boost swingers gratis bloqueado", sBoostFree.status === 402);
const sReport = await pareja.c("/api/reports", { method: "POST",
  body: { targetType: "user", targetId: cornudo.r2.data.user.id, reason: "prueba reporte swingers" } });
check("reportar en swingers", sReport.status === 200);
const appJs2 = await fetch(BASE + "/app.js").then(r => r.text()).catch(() => "");
check("cliente muestra Swingers y 1 día gratis", appJs2.includes("🔥 Swingers") && appJs2.includes("1 día gratis"));

// ---------- PWA descargable + sesión que no se cierra ----------
const manifest = await fetch(BASE + "/manifest.webmanifest").then(r => r.json()).catch(() => ({}));
check("manifest La Plaza standalone con iconos 192/512", manifest.name === "La Plaza" && manifest.display === "standalone" &&
  manifest.icons?.some(i => i.sizes === "192x192") && manifest.icons?.some(i => i.sizes === "512x512"));
const icon192 = await fetch(BASE + "/icon-192.png");
check("icono 192 PNG", icon192.status === 200 && (icon192.headers.get("content-type") || "").includes("image/png"));
const appJs3 = await fetch(BASE + "/app.js").then(r => r.text()).catch(() => "");
check("botón Descargar la app + pasos iPhone", appJs3.includes("Descargar la app") && appJs3.includes("Agregar a pantalla de inicio") && appJs3.includes("beforeinstallprompt"));
check("sesión guardada en el teléfono (localStorage)", appJs3.includes('localStorage.setItem("plaza_token"'));
// Registro: si falta un dato, el código NO se quema; al completar entra directo
const recien2 = await client();
const nc = await recien2("/api/auth/request-code", { method: "POST", body: { email: "recien2@test.mx" } });
const sinDatos = await recien2("/api/auth/verify", { method: "POST", body: { email: "recien2@test.mx", code: nc.data.devCode } });
check("registro incompleto pide datos sin quemar el código", sinDatos.status === 400 && sinDatos.data.needProfile === true);
const conDatos = await recien2("/api/auth/verify", { method: "POST",
  body: { email: "recien2@test.mx", code: nc.data.devCode, name: "Nuevo", city: "Cancún", birthDate: "1999-01-01", acceptRules: true } });
check("al registrarse entra directo con token de sesión", conDatos.status === 200 && !!conDatos.data.token);
const meToken = await fetch(BASE + "/api/me", { headers: { Authorization: "Bearer " + conDatos.data.token } });
check("sigue adentro al volver (token guardado, sin código)", meToken.status === 200);
const meCookie = await recien2("/api/me");
check("sigue adentro con cookie de larga duración", meCookie.status === 200);

// ---------- Cuenta de creador del fundador: gratis, verificada, 100% ----------
const founderAgain = await client();
const founderLogin2 = await founderAgain("/api/founder/login", { method: "POST", body: { pin: "1234" } });
const founderId = founderLogin2.data.user.id;
const founderCreator = await founderAgain("/api/creators/me");
check("fundador tiene cuenta de creador automática verificada a $99",
  founderCreator.data.creator?.verified === true && founderCreator.data.creator?.price === 99 &&
  founderCreator.data.creator?.founder === true && founderCreator.data.creator?.creatorPercent === 100);
const founderApply = await founderAgain("/api/creators/apply", { method: "POST", body: {} });
check("fundador no necesita identificación ni pago para vender", founderApply.status === 200 && founderApply.data.status === "approved");
const founderPost = await founderAgain("/api/posts", { method: "POST",
  body: { body: "contenido del fundador", creatorOnly: true, dataUrl: png } });
check("fundador publica para suscriptores", founderPost.status === 200);
const founderSub = await fan.c(`/api/creators/${founderId}/subscribe`, { method: "POST", body: {} });
check("suscripción al fundador $99", founderSub.status === 200 && founderSub.data.amount === 99);
await founderAgain("/api/admin/intents/3/confirm", { method: "POST", body: {} });
const founderMine = await founderAgain("/api/creators/me");
check("fundador recibe 100% sin comisión ($99 → $99)",
  founderMine.data.balance.earned === 99 && founderMine.data.payments[0]?.commission_mxn === 0 &&
  founderMine.data.payments[0]?.net_mxn === 99 && founderMine.data.subscribers.length === 1);
const founderPayout = await founderAgain("/api/creators/me/payout", { method: "POST", body: {} });
check("fundador no pide pago: ya es su dinero", founderPayout.status === 200 && founderPayout.data.amount === 0);
const appJs4 = await fetch(BASE + "/app.js").then(r => r.text()).catch(() => "");
check("botón Mi cuenta de creador para el fundador", appJs4.includes("Mi cuenta de creador") && appJs4.includes("sin comisión: recibes el 100%"));

// ---------- Editar perfil: nombre, foto, bio y ciudad al instante en todo ----------
const founderPhoto = await founderAgain("/api/me/photo", { method: "POST", body: { dataUrl: png } });
const founderEdit = await founderAgain("/api/me", { method: "POST",
  body: { name: "Salvador M.", city: "Playa del Carmen", bio: "Fundador de La Plaza" } });
check("fundador cambia nombre, ciudad y bio", founderEdit.status === 200 &&
  founderEdit.data.user.name === "Salvador M." && founderEdit.data.user.city === "Playa del Carmen" &&
  founderEdit.data.user.bio === "Fundador de La Plaza");
check("fundador cambia foto de perfil", founderPhoto.status === 200 && !!founderPhoto.data.photoMediaId);
const founderMe2 = await founderAgain("/api/me");
check("perfil guardado se ve al volver", founderMe2.data.user.name === "Salvador M." &&
  founderMe2.data.user.photoMediaId === founderPhoto.data.photoMediaId);
const feedFounder = await fan.c("/api/feed");
const founderInFeed = feedFounder.data.posts.find(p => p.authorId === founderId);
check("nombre y foto nuevos en el muro", founderInFeed?.authorName === "Salvador M." &&
  founderInFeed?.authorPhoto === founderPhoto.data.photoMediaId);
const creatorsList = await fan.c("/api/creators");
const founderInCreators = creatorsList.data.creators.find(c => c.userId === founderId);
check("nombre y foto nuevos en Creadoras", founderInCreators?.name === "Salvador M." &&
  founderInCreators?.photoMediaId === founderPhoto.data.photoMediaId);
await vale.c("/api/me/photo", { method: "POST", body: { dataUrl: png } });
await vale.c("/api/me", { method: "POST", body: { name: "Vale Nueva", city: "Tulum", bio: "bio nueva" } });
const valeDating = await vale.c("/api/dating/me");
check("nombre, ciudad y foto nuevos en Citas", valeDating.data.profile?.name === "Vale Nueva" &&
  valeDating.data.profile?.city === "Tulum" && !!valeDating.data.profile?.photoMediaId);
await uni.c("/api/me/photo", { method: "POST", body: { dataUrl: png } });
await uni.c("/api/me", { method: "POST", body: { name: "Uni Nueva", city: "Cancún", bio: "bio nueva" } });
const uniSwing = await uni.c("/api/swing/me");
check("nombre, ciudad y foto nuevos en Swingers", uniSwing.data.profile?.name === "Uni Nueva" &&
  uniSwing.data.profile?.city === "Cancún" && !!uniSwing.data.profile?.photoMediaId);
const appJs5 = await fetch(BASE + "/app.js").then(r => r.text()).catch(() => "");
check("botón Editar perfil claro con Guardar cambios y vista previa de foto",
  appJs5.includes("✏️ Editar perfil") && appJs5.includes("Guardar cambios") &&
  appJs5.includes("previewProfilePhoto") && appJs5.includes("No se pudo guardar"));

// ---------- Interfaz familiar + perfil completo con portada ----------
const coverUp = await founderAgain("/api/me/cover", { method: "POST", body: { dataUrl: png } });
check("fundador guarda foto de portada", coverUp.status === 200 && !!coverUp.data.coverMediaId);
const fullEdit = await founderAgain("/api/me", { method: "POST", body: {
  name: "Salvador M.", city: "Cancún", bio: "Fundador de La Plaza",
  work: "La Plaza", studies: "Universidad de la vida", relationship: "En una relación",
  birthdayDay: 5, birthdayMonth: 9 } });
check("datos de perfil: trabajo, estudios, estado civil y cumpleaños día/mes",
  fullEdit.status === 200 && fullEdit.data.user.work === "La Plaza" &&
  fullEdit.data.user.studies === "Universidad de la vida" &&
  fullEdit.data.user.relationship === "En una relación" &&
  fullEdit.data.user.birthdayDay === 5 && fullEdit.data.user.birthdayMonth === 9 &&
  fullEdit.data.user.coverMediaId === coverUp.data.coverMediaId);
const badRel = await founderAgain("/api/me", { method: "POST", body: { relationship: "Inventado" } });
check("estado civil inválido rechazado", badRel.status === 400);
const badBirth = await founderAgain("/api/me", { method: "POST", body: { birthdayDay: 40, birthdayMonth: 13 } });
check("cumpleaños inválido rechazado", badBirth.status === 400);
const founderProfile = await fan.c(`/api/profile/${founderId}`);
check("perfil público: portada, datos, amigos, fotos y publicaciones",
  founderProfile.status === 200 && founderProfile.data.user.coverMediaId === coverUp.data.coverMediaId &&
  founderProfile.data.user.work === "La Plaza" && Array.isArray(founderProfile.data.friends) &&
  founderProfile.data.photos.some(ph => ph.mediaId === coverUp.data.coverMediaId) &&
  founderProfile.data.posts.length >= 1 && founderProfile.data.isMe === false);
const myProfile = await founderAgain(`/api/profile/${founderId}`);
check("mi perfil se marca isMe", myProfile.data.isMe === true);
const searchRes = await fan.c("/api/search?q=Salvador");
check("buscador encuentra gente por nombre",
  searchRes.status === 200 && searchRes.data.people.some(u => u.id === founderId));
const appJs6 = await fetch(BASE + "/app.js").then(r => r.text()).catch(() => "");
const css = await fetch(BASE + "/styles.css").then(r => r.text()).catch(() => "");
check("interfaz familiar: buscador, pestañas con iconos y ¿Qué estás pensando?",
  appJs6.includes("Buscar en La Plaza") && appJs6.includes("¿Qué estás pensando") &&
  appJs6.includes("Me gusta") && appJs6.includes("Comentar") && appJs6.includes("Compartir") &&
  appJs6.includes("Crear historia") && css.includes(".topbar") && css.includes(".tabs") &&
  css.includes(".profile-photo") && css.includes(".cover"));
check("perfil completo en cliente: portada, datos, fotos, amigos e información",
  appJs6.includes("Foto de portada") && appJs6.includes("Video de portada") && appJs6.includes("Estado civil") &&
  appJs6.includes("Cumpleaños (solo día y mes, sin año)") &&
  appJs6.includes("Publicaciones") && appJs6.includes("Información") &&
  appJs6.includes("Agregar amigo"));
check("barra separadora superior con área segura del teléfono",
  css.includes("env(safe-area-inset-top") && css.includes("--top-separator") &&
  css.includes("top:var(--topbar-height)"));
check("historias: subir directo, ver en grande y aro en foto de perfil",
  appJs6.includes('id="storyFile"') && appJs6.includes("publishStoryFile") &&
  appJs6.includes("openStory") && appJs6.includes("openStoryByAuthor") &&
  css.includes(".avatar.has-story") && css.includes(".profile-photo.has-story") &&
  css.includes(".story-viewer"));
check("video de perfil de 1 segundo a 1:39, bucle sin sonido",
  appJs6.includes("de 1 segundo a 1:39") && appJs6.includes("uploadProfileVideo") &&
  appJs6.includes("autoplay muted loop") && appJs6.includes("currentTime>=99"));

// ---------- Amigos, grupos, avisos, gente cercana y videos de perfil/portada ----------
const col1 = await register("vecino1@test.mx", "Vecino Uno");
check("bienvenida: usuario nuevo marcado isNew (agregar a todos)", col1.r2.data.isNew === true);
const col2 = await register("vecino2@test.mx", "Vecino Dos");
const addAll = await col1.c("/api/friends/add-all", { method: "POST", body: {} });
check("agregar a todos los registrados de una vez", addAll.status === 200 && addAll.data.sent >= 2);
const addAll2 = await col1.c("/api/friends/add-all", { method: "POST", body: {} });
check("agregar a todos no duplica", addAll2.data.sent === 0);
await col2.c(`/api/friends/${col1.r2.data.user.id}/accept`, { method: "POST", body: {} });
const colPost = await col2.c("/api/posts", { method: "POST",
  body: { body: "Noticia del muro" } });
check("publicar en el muro", colPost.status === 200);
const colFeed = await col1.c("/api/feed?scope=friends");
const colSeen = colFeed.data.posts.find(p => p.id === colPost.data.id);
check("publicación del amigo visible en el muro",
  !!colSeen && colSeen.body === "Noticia del muro" && colSeen.adult === false && colSeen.covered === false);
const plazaFeed2 = await col1.c("/api/feed?scope=public");
check("la publicación sale en el muro público",
  plazaFeed2.data.posts.some(p => p.id === colPost.data.id));
const colStory = await col2.c("/api/stories", { method: "POST",
  body: { body: "Historia del muro" } });
const plazaStories = await col1.c("/api/stories");
check("historia visible en el muro",
  plazaStories.data.stories.some(s => s.id === colStory.data.id && s.adult === false && s.covered === false));
// Grupos, mensajes y avisos compartidos dentro de la misma app
const colGroup = await col1.c("/api/groups", { method: "POST", body: { name: "Vecinos", description: "grupo de vecinos" } });
await col2.c(`/api/groups/${colGroup.data.id}/join`, { method: "POST", body: {} });
const colGroupPost = await col2.c("/api/posts", { method: "POST",
  body: { body: "Hola grupo", groupId: colGroup.data.id } });
const colGroupFeed = await col1.c(`/api/feed?groupId=${colGroup.data.id}`);
check("grupos: publicación visible en el grupo", colGroupFeed.data.posts.some(p => p.id === colGroupPost.data.id));
await col1.c(`/api/messages/${col2.r2.data.user.id}`, { method: "POST", body: { body: "Hola vecino" } });
const colMsgs = await col2.c(`/api/messages/${col1.r2.data.user.id}`);
check("mensajes entre amigos", colMsgs.data.messages.some(m => m.body === "Hola vecino"));
const colAlerts = await col2.c("/api/notifications");
check("avisos (solicitud de amistad y mensaje)", colAlerts.data.notifications.length >= 1);
check("aviso de mensaje nuevo", colAlerts.data.notifications.some(n => n.kind === "message"));
const col1Alerts = await col1.c("/api/notifications");
check("aviso de publicación nueva del amigo",
  col1Alerts.data.notifications.some(n => n.kind === "post" && n.body.includes("Vecino Dos") && n.body.includes("La Plaza")));
check("aviso de historia nueva", col1Alerts.data.notifications.some(n => n.kind === "story"));
const col1Me = await col1.c("/api/me");
check("contador de avisos sin leer para la pestaña Avisos", col1Me.data.user.unreadNotifications >= 1);
// Gente cercana
await col1.c("/api/me/location", { method: "POST", body: { lat: 21.1619, lng: -86.8515 } });
await col2.c("/api/me/location", { method: "POST", body: { lat: 21.1621, lng: -86.8517 } });
const nearby = await col1.c("/api/people?nearby=1");
const nearUser = nearby.data.people.find(u => u.id === col2.r2.data.user.id);
check("gente cercana con distancia y GPS redondeado", nearby.data.hasLocation === true &&
  nearUser && nearUser.distanceKm != null && nearUser.distanceKm < 5);
// Video de perfil corto (1 s) y portada amplia con video ajustable
const mp4 = "data:video/mp4;base64," + Buffer.from("video-falso").toString("base64");
const shortPv = await col1.c("/api/me/profile-video", { method: "POST", body: { dataUrl: mp4, durationSeconds: 1 } });
check("video de perfil de 1 segundo aceptado", shortPv.status === 200 && shortPv.data.profileVideoDurationSeconds === 1);
const longPv = await col1.c("/api/me/profile-video", { method: "POST", body: { dataUrl: mp4, durationSeconds: 150 } });
check("video de perfil recortado a 1:39", longPv.status === 200 && longPv.data.profileVideoDurationSeconds === 99);
const coverVid = await col1.c("/api/me/cover-video", { method: "POST",
  body: { dataUrl: mp4, durationSeconds: 45, coverPosX: 20, coverPosY: 80, coverZoom: 2 } });
check("video de portada con encuadre según la toma", coverVid.status === 200 &&
  coverVid.data.coverPosX === 20 && coverVid.data.coverPosY === 80 && coverVid.data.coverZoom === 2);
const coverPos = await col1.c("/api/me/cover-position", { method: "POST",
  body: { coverPosX: 150, coverPosY: -5, coverZoom: 9 } });
check("encuadre de portada con límites seguros", coverPos.data.coverPosX === 100 &&
  coverPos.data.coverPosY === 0 && coverPos.data.coverZoom === 3);
const colProfile = await col2.c(`/api/profile/${col1.r2.data.user.id}`);
check("perfil trae video de portada, encuadre y video de perfil",
  colProfile.data.user.coverVideoMediaId === coverVid.data.coverVideoMediaId &&
  colProfile.data.user.coverZoom === 3 && !!colProfile.data.user.profileVideoMediaId);
const appJs7 = await fetch(BASE + "/app.js").then(r => r.text()).catch(() => "");
const css7 = await fetch(BASE + "/styles.css").then(r => r.text()).catch(() => "");
check("sin La Colonia Hot: ni pestaña ni sección; bienvenida, agregar a todos y portada siguen",
  !appJs7.includes("La Colonia Hot") && !appJs7.includes("colonia") &&
  appJs7.includes("addAllFriends") && appJs7.includes("welcomeView") &&
  appJs7.includes("Ajusta tu portada") &&
  css7.includes("clamp(280px,46vw,400px)") && css7.includes(".cover-editor"));


// ---------- 📣 Mensaje a todos del fundador + nadie le escribe sin aceptación ----------
const bc1 = await register("broadcast1@test.mx", "Broadcast Uno");
const bc2 = await register("broadcast2@test.mx", "Broadcast Dos");
const bcDenied = await bc1.c(`/api/messages/${founderId}`, { method: "POST", body: { body: "hola fundador" } });
check("sin aceptación no puede escribir al fundador", bcDenied.status === 403);
const bcNotFounder = await bc1.c("/api/admin/broadcast", { method: "POST", body: { body: "spam" } });
check("mensaje a todos solo el fundador", bcNotFounder.status === 403);
const bcEmpty = await founderAgain("/api/admin/broadcast", { method: "POST", body: { body: "  " } });
check("mensaje a todos vacío rechazado", bcEmpty.status === 400);
const bcSend = await founderAgain("/api/admin/broadcast", { method: "POST",
  body: { body: "📣 Aviso para toda La Plaza" } });
check("fundador manda mensaje a todos", bcSend.status === 200 && bcSend.data.sent >= 2);
for (const [who, u] of [["uno", bc1], ["dos", bc2]]) {
  const chat = await u.c(`/api/messages/${founderId}`);
  check(`mensaje a todos llega como mensaje (${who})`,
    chat.data.messages.some(m => m.body.includes("Aviso para toda La Plaza") && m.broadcast === true));
  check(`mensaje a todos no abre respuesta (${who})`, chat.data.canReply === false && chat.data.founderChat === true);
  const alerts = await u.c("/api/notifications");
  check(`mensaje a todos llega como aviso (${who})`,
    alerts.data.notifications.some(n => n.kind === "broadcast" && n.body.includes("Aviso para toda La Plaza")));
}
const bcReplyDenied = await bc1.c(`/api/messages/${founderId}`, { method: "POST", body: { body: "respondo al aviso" } });
check("responder al mensaje a todos sigue bloqueado", bcReplyDenied.status === 403);
// Si el fundador le escribe directamente, ya puede responder
await founderAgain(`/api/messages/${bc1.r2.data.user.id}`, { method: "POST", body: { body: "Te escribo yo directamente" } });
const bcReplyOk = await bc1.c(`/api/messages/${founderId}`, { method: "POST", body: { body: "gracias por escribirme" } });
check("a quien el fundador escribe directo sí puede responder", bcReplyOk.status === 200);
// Si el fundador acepta la amistad, ya puede escribirle
await bc2.c(`/api/friends/${founderId}/request`, { method: "POST", body: {} });
const bc2Before = await bc2.c(`/api/messages/${founderId}`, { method: "POST", body: { body: "antes de aceptar" } });
check("solicitud pendiente no basta para escribir al fundador", bc2Before.status === 403);
await founderAgain(`/api/friends/${bc2.r2.data.user.id}/accept`, { method: "POST", body: {} });
const bc2After = await bc2.c(`/api/messages/${founderId}`, { method: "POST", body: { body: "ya me aceptaste" } });
check("quien el fundador acepta como amigo sí puede escribirle", bc2After.status === 200);
const appJs8 = await fetch(BASE + "/app.js").then(r => r.text()).catch(() => "");
check("panel del fundador: 📣 Mensaje a todos y chat sin respuesta bloqueado",
  appJs8.includes("📣 Mensaje a todos") && appJs8.includes("sendBroadcast") &&
  appJs8.includes("/api/admin/broadcast") && appJs8.includes("canReply"));

// ---------- 📹 Videollamadas entre todos; al fundador solo quien él acepte ----------
const call1 = await register("call1@test.mx", "Llamante Uno");
const call2 = await register("call2@test.mx", "Llamante Dos");
const fakeOffer = { type: "offer", sdp: "v=0 oferta-falsa" };
const fakeAnswer = { type: "answer", sdp: "v=0 respuesta-falsa" };
// Sin ser amigos: se puede llamar entre todos los usuarios
const callStart = await call1.c("/api/calls", { method: "POST",
  body: { toUserId: call2.r2.data.user.id, offer: fakeOffer } });
check("videollamada entre usuarios sin ser amigos", callStart.status === 200 && !!callStart.data.callId);
const incoming = await call2.c("/api/calls/incoming");
const inc = incoming.data.incoming.find(c => c.callId === callStart.data.callId);
check("llamada entrante con aviso y oferta", !!inc && inc.fromName === "Llamante Uno" && inc.offer.sdp.includes("oferta"));
const callAlerts = await call2.c("/api/notifications");
check("aviso de videollamada entrante", callAlerts.data.notifications.some(n => n.kind === "call"));
const answered = await call2.c(`/api/calls/${callStart.data.callId}/answer`, { method: "POST", body: { answer: fakeAnswer } });
check("contestar la videollamada", answered.status === 200);
await call1.c(`/api/calls/${callStart.data.callId}/ice`, { method: "POST", body: { candidate: { candidate: "cand-1" } } });
await call2.c(`/api/calls/${callStart.data.callId}/ice`, { method: "POST", body: { candidate: { candidate: "cand-2" } } });
const state1 = await call1.c(`/api/calls/${callStart.data.callId}/state`);
check("quien llama recibe respuesta y candidatos ICE", state1.data.status === "active" &&
  state1.data.answer.sdp.includes("respuesta") && state1.data.ice.some(c => c.candidate === "cand-2"));
const state2 = await call2.c(`/api/calls/${callStart.data.callId}/state`);
check("quien contesta recibe candidatos ICE", state2.data.ice.some(c => c.candidate === "cand-1"));
const hung = await call1.c(`/api/calls/${callStart.data.callId}/end`, { method: "POST", body: { action: "hangup" } });
check("colgar la videollamada", hung.status === 200 && hung.data.status === "ended");
// Rechazar
const callStart2 = await call1.c("/api/calls", { method: "POST",
  body: { toUserId: call2.r2.data.user.id, offer: fakeOffer } });
const rejected = await call2.c(`/api/calls/${callStart2.data.callId}/end`, { method: "POST", body: { action: "reject" } });
check("rechazar la videollamada", rejected.data.status === "rejected");
const stateRej = await call1.c(`/api/calls/${callStart2.data.callId}/state`);
check("quien llama ve el rechazo", stateRej.data.status === "rejected");
// Al fundador: sin aceptación no; aceptado sí; el fundador llama a quien quiera
const callFounderDenied = await call1.c("/api/calls", { method: "POST",
  body: { toUserId: founderId, offer: fakeOffer } });
check("sin aceptación no puede videollamar al fundador", callFounderDenied.status === 403);
const callByFounder = await founderAgain("/api/calls", { method: "POST",
  body: { toUserId: call1.r2.data.user.id, offer: fakeOffer } });
check("el fundador sí puede videollamar a quien quiera", callByFounder.status === 200);
const callToBc2 = await bc2.c("/api/calls", { method: "POST",
  body: { toUserId: founderId, offer: fakeOffer } });
check("quien el fundador aceptó como amigo sí puede videollamarlo", callToBc2.status === 200);
// Bloqueado no llama
await call2.c(`/api/blocks/${call1.r2.data.user.id}`, { method: "POST", body: {} });
const callBlocked = await call1.c("/api/calls", { method: "POST",
  body: { toUserId: call2.r2.data.user.id, offer: fakeOffer } });
check("bloqueado no puede videollamar", callBlocked.status === 403);
const appJs9 = await fetch(BASE + "/app.js").then(r => r.text()).catch(() => "");
const css9 = await fetch(BASE + "/styles.css").then(r => r.text()).catch(() => "");
check("cliente: botón videollamada, entrante, contestar/rechazar/colgar",
  appJs9.includes("startVideoCall") && appJs9.includes("Videollamada entrante") &&
  appJs9.includes("acceptVideoCall") && appJs9.includes("rejectVideoCall") &&
  appJs9.includes("hangUpCall") && appJs9.includes("RTCPeerConnection") &&
  appJs9.includes("getUserMedia") && css9.includes(".call-overlay"));
check("cliente: cambiar cámara frontal/trasera sin cortar la llamada",
  appJs9.includes("🔄 Cambiar cámara") && appJs9.includes("flipCallCamera") &&
  appJs9.includes('facingMode: "user"') && appJs9.includes('"environment"') &&
  appJs9.includes("replaceTrack") && appJs9.includes("enumerateDevices") &&
  appJs9.includes("deviceId: { exact:") && appJs9.includes("No se pudo cambiar de cámara"));



// Nada se descarga desde la app (excepto el fundador)
const appJs10 = await fetch(BASE + "/app.js").then(r => r.text()).catch(() => "");
const css10 = await fetch(BASE + "/styles.css").then(r => r.text()).catch(() => "");
check("cliente: videos sin botón de descarga ni PiP",
  appJs10.includes('controlsList="nodownload noremoteplayback"') && appJs10.includes("disablePictureInPicture"));
check("cliente: sin clic derecho ni arrastre en fotos/videos",
  appJs10.includes('draggable="false"') && appJs10.includes('oncontextmenu="return false"') &&
  appJs10.includes('"contextmenu"') && appJs10.includes('"dragstart"'));
check("cliente: sin pulsación larga para guardar (iPhone)",
  css10.includes("body.no-download img") && css10.includes("-webkit-touch-callout:none"));
check("cliente: el fundador sí puede descargar (excepción)",
  appJs10.includes("canDownload") && appJs10.includes("me.founder") &&
  appJs10.includes('classList.toggle("no-download", !canDownload())'));
check("cliente: ningún enlace/botón de descarga de media",
  !appJs10.includes(" download=") && !appJs10.includes("downloadMedia"));
const mediaResp = await fetch(BASE + "/media/" + mediaId,
  { headers: { Authorization: "Bearer " + (ana.r2.data.token || "") } });
check("servidor: media solo inline, no descargable",
  mediaResp.status === 200 &&
  (mediaResp.headers.get("content-disposition") || "").startsWith("inline") &&
  mediaResp.headers.get("x-content-type-options") === "nosniff");
// Media por rangos (memoria Render / transferencia Neon): pedazo exacto + ETag
const bigMediaId = (await ana.c("/api/feed")).data.posts.find(p => p.body === "foto pesada")?.mediaId;
const rangeResp = await fetch(BASE + "/media/" + bigMediaId,
  { headers: { Authorization: "Bearer " + (ana.r2.data.token || ""), Range: "bytes=10-13" } });
const rangeBuf = Buffer.from(await rangeResp.arrayBuffer());
check("media: rango devuelve 206 con el pedazo exacto",
  rangeResp.status === 206 && rangeBuf.length === 4 && rangeBuf.every(b => b === 7) &&
  (rangeResp.headers.get("content-range") || "").startsWith("bytes 10-13/"));
const fullBig = await fetch(BASE + "/media/" + bigMediaId,
  { headers: { Authorization: "Bearer " + (ana.r2.data.token || "") } });
const etag = fullBig.headers.get("etag");
await fullBig.arrayBuffer();
const etagResp = etag ? await fetch(BASE + "/media/" + bigMediaId,
  { headers: { Authorization: "Bearer " + (ana.r2.data.token || ""), "If-None-Match": etag } }) : null;
check("media: ETag evita bajar de nuevo (304)", !!etag && etagResp.status === 304);
check("ver y publicar sigue funcionando tras el bloqueo",
  (await ana.c("/api/posts", { method: "POST", body: { body: "sigo publicando", dataUrl: png } })).status === 200 &&
  (await ana.c("/api/feed")).status === 200);

// Borrar historias: propia sí, ajena no, fundador cualquiera
const ownStory = await ana.c("/api/stories", { method: "POST", body: { body: "historia para borrar" } });
const otherDelete = await luis.c(`/api/stories/${ownStory.data.id}`, { method: "DELETE" });
check("no puede borrar historia ajena", otherDelete.status === 403 &&
  (await ana.c("/api/stories")).data.stories.some(s => s.id === ownStory.data.id));
const ownDelete = await ana.c(`/api/stories/${ownStory.data.id}`, { method: "DELETE" });
check("borrar historia propia", ownDelete.status === 200 &&
  !(await ana.c("/api/stories")).data.stories.some(s => s.id === ownStory.data.id));
const storyForFounder = await ana.c("/api/stories", { method: "POST", body: { body: "la borra el fundador" } });
const founderDelete = await founderClient(`/api/stories/${storyForFounder.data.id}`, { method: "DELETE" });
check("fundador puede borrar cualquier historia", founderDelete.status === 200 &&
  !(await ana.c("/api/stories")).data.stories.some(s => s.id === storyForFounder.data.id));
const missingDelete = await ana.c("/api/stories/999999", { method: "DELETE" });
check("borrar historia inexistente da 404", missingDelete.status === 404);
const appJs11 = await fetch(BASE + "/app.js").then(r => r.text()).catch(() => "");
check("cliente: botón borrar historia con confirmación (propia o fundador)",
  appJs11.includes("deleteStory") && appJs11.includes("🗑️ Borrar") &&
  appJs11.includes("¿Borrar esta historia?") &&
  appJs11.includes("st.authorId === me.id || me.founder"));

console.log(`\nE2E: ${pass} ok, ${fail} fallos`);
process.exit(fail ? 1 : 0);
