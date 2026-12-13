const app = document.getElementById("app");
let me = null, view = "feed", lastPosts = {}, scope = "public", chatWith = null, groupOpen = null;
let profileId = null, profileTab = "posts", searchTerm = "", lastStories = [];
let nearbyOnly = false;
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
// Sesión guardada en el teléfono: token en localStorage + cookie de 90 días
// (fundador ~10 años). Al registrarse entra directo y no se cierra al volver.
const saveToken = t => { if (t) try { localStorage.setItem("plaza_token", t); } catch {} };
const getToken = () => { try { return localStorage.getItem("plaza_token") || ""; } catch { return ""; } };
async function api(path, opts = {}) {
  const token = getToken();
  const r = await fetch(path, { credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) }, ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data.error || "Algo falló."), { data });
  return data;
}
// ---------- Nada se descarga desde la app ----------
// Fotos y videos solo se ven: sin botón de descarga, sin clic derecho ni
// pulsación larga para guardar, sin arrastrar. Excepción: Salvador como
// fundador sí puede descargar si quiere (me.founder).
const canDownload = () => !!(me && me.founder);
const nd = () => canDownload() ? "" : 'draggable="false" oncontextmenu="return false"';
const ndv = () => canDownload() ? "" : 'draggable="false" oncontextmenu="return false" controlsList="nodownload noremoteplayback" disablePictureInPicture';
for (const ev of ["contextmenu", "dragstart"]) {
  document.addEventListener(ev, e => {
    if (canDownload()) return;
    if (e.target && e.target.closest && e.target.closest("img, video")) e.preventDefault();
  }, true);
}
const hasActiveStory = authorId => !!authorId && lastStories.some(st => st.authorId === authorId);
const avatar = (name, photo, authorId = null, profileVideo = null) => {
  const active = hasActiveStory(authorId);
  const media = profileVideo
    ? `<video ${ndv()} src="/media/${profileVideo}" ${photo ? `poster="/media/${photo}"` : ""} autoplay muted loop ontimeupdate="if(this.currentTime>=99){this.currentTime=0;this.play().catch(()=>{})}" playsinline preload="metadata" aria-label="Foto de perfil en movimiento"></video>`
    : photo ? `<img ${nd()} src="/media/${photo}" alt="">` : esc((name || "?")[0].toUpperCase());
  return `<div class="avatar${active ? " has-story" : ""}"${active ? ` title="Ver historia" onclick="openStoryByAuthor(event,${authorId})"` : ""}>${media}</div>`;
};
const timeAgo = (iso) => {
  const mins = Math.max(0, Math.floor((Date.now() - new Date(iso)) / 60000));
  if (mins < 1) return "Ahora mismo";
  if (mins < 60) return `Hace ${mins} min`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `Hace ${hours} h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return days === 1 ? "Ayer" : `Hace ${days} días`;
  return new Date(iso).toLocaleDateString("es-MX", { day: "numeric", month: "long" });
};
// Sin límite de foto para el usuario: la app comprime sola en el teléfono
// (máx. 1600 px lado mayor, JPEG 0.85) antes de subir. Video: máx. 100 MB.
const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
const rawFileToDataUrl = file => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(file); });
async function compressPhoto(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
    const scale = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", 0.85);
  } finally { URL.revokeObjectURL(url); }
}
async function fileToDataUrl(file) {
  if (file.type.startsWith("video/")) {
    if (file.size > MAX_VIDEO_BYTES)
      throw new Error("El video pasa de 100 MB. Elige uno más corto o de menor calidad.");
    return rawFileToDataUrl(file);
  }
  if (file.type.startsWith("image/") && file.type !== "image/gif") {
    try {
      const compressed = await compressPhoto(file);
      // Si la original ya era más ligera, se manda la original.
      if (compressed.length * 0.75 < file.size || file.size > 1024 * 1024) return compressed;
    } catch { /* formato que el teléfono no pudo abrir: se manda tal cual */ }
  }
  return rawFileToDataUrl(file);
}
// ---------- Descargar la app (PWA instalable) ----------
let installPrompt = null;
window.addEventListener("beforeinstallprompt", e => { e.preventDefault(); installPrompt = e; });
window.addEventListener("appinstalled", () => { installPrompt = null; render(); });
const isStandalone = () => window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const isIOS = () => /iPhone|iPad|iPod/.test(navigator.userAgent);
const installButton = () => isStandalone() ? "" :
  `<div class="card center"><button style="width:100%" onclick="installApp()">📲 Descargar la app</button>
   <p class="muted">Queda en tu teléfono con su icono, como cualquier app. Tu sesión queda guardada: entras directo, sin código cada vez.</p>
   <div id="installSteps"></div></div>`;
window.installApp = async () => {
  if (installPrompt) { installPrompt.prompt(); const r = await installPrompt.userChoice; if (r.outcome === "accepted") installPrompt = null; return; }
  const box = document.getElementById("installSteps");
  if (box) box.innerHTML = isIOS()
    ? `<p style="text-align:left">En iPhone es así de fácil:<br><br>
       <b>1.</b> Toca <b>Compartir</b> ⬆️ (abajo en Safari)<br>
       <b>2.</b> Toca <b>«Agregar a pantalla de inicio»</b> ➕<br>
       <b>3.</b> Toca <b>Agregar</b> y listo: La Plaza queda con su icono en tu teléfono.</p>`
    : `<p style="text-align:left">Toca el menú <b>⋮</b> de tu navegador y elige <b>«Instalar app»</b> o <b>«Agregar a pantalla de inicio»</b>. Queda con su icono en tu teléfono.</p>`;
};
const TABS = [["feed","🏠","Muro"],["dating","💘","Citas"],["swing","🍍","Swingers"],
  ["creators","🔞","Creadoras"],["people","👥","Gente"],["groups","🧑‍🤝‍🧑","Grupos"],
  ["messages","💬","Mensajes"],["alerts","🔔","Avisos"],["profile","👤","Perfil"]];
function shell(inner) {
  app.innerHTML = `
    <div class="topbar">
      <div class="logo-badge" onclick="go('feed')" title="La Plaza">P</div>
      <div class="logo-text">La <span>Plaza</span></div>
      ${me ? `<div class="searchbox">🔍<input id="searchInput" placeholder="Buscar en La Plaza"
          value="${esc(searchTerm)}" onkeydown="if(event.key==='Enter')doSearch(this.value)"></div>
        <div class="top-avatar" onclick="openProfile(${me.id})" title="${esc(me.name)}">${avatar(me.name, me.photoMediaId, me.id, me.profileVideoMediaId)}</div>`
        : `<div class="grow"></div><div class="muted">Solo 18+</div>`}
    </div>
    ${me ? `<nav class="tabs">${TABS.map(([v,ico,l]) =>
      `<button class="${view===v?"on":""}" onclick="go('${v}')"><span class="ico">${ico}</span>${l}${v === "alerts" && me.unreadNotifications ? ` <span class="badge">${me.unreadNotifications}</span>` : ""}</button>`).join("")}</nav>` : ""}
    <div class="wrap">${inner}</div>`;
}
window.go = v => { view = v; chatWith = null; groupOpen = null; datingChat = null; swingChat = null;
  if (v === "profile") { profileId = me.id; profileTab = "posts"; }
  render(); };
window.openProfile = id => { profileId = id; profileTab = "posts"; view = "profile"; render(); };
window.doSearch = term => { searchTerm = term.trim(); view = "search"; render(); };

async function render() {
  try { if (!me) me = (await api("/api/me")).user; } catch { me = null; }
  document.body.classList.toggle("no-download", !canDownload());
  if (!me) return loginView();
  startCallPolling();
  ({ feed: feedView, welcome: welcomeView, dating: datingView, swing: swingView, creators: creatorsView, people: peopleView, groups: groupsView, messages: messagesView,
     alerts: alertsView, profile: profileView, search: searchView }[view] || feedView)();
}

// ---------- Entrada / registro 18+ ----------
function loginView(msg = "") {
  shell(`<h1>La Plaza</h1><p>La red social de los adultos. Publica, haz amigos, únete a grupos y chatea.
    Sin la censura de las demás: el contenido de adultos va marcado y tapado; lo ves 1 segundo gratis y con Premium sin límite.</p>
    <p><b>🎁 1 día gratis de Premium al registrarte</b>, sin tarjeta. Después, $69 al mes los primeros 2 meses y $119 en adelante.</p>
    <p class="muted">Solo mayores de 18 años · <a href="#" onclick="rulesView();return false">Reglas</a></p>
    ${msg ? `<div class="error">${esc(msg)}</div>` : ""}
    <div class="card"><h2>Entrar o registrarte</h2>
    <input id="email" type="email" placeholder="Tu correo" autocomplete="email">
    <button style="width:100%" onclick="requestCode()">Enviarme mi código</button>
    <div id="codeBox" style="display:none">
      <input id="code" inputmode="numeric" placeholder="Código de 6 dígitos">
      <p class="muted">¿Primera vez? Completa tu registro:</p>
      <input id="name" placeholder="Tu nombre"><input id="city" placeholder="Tu ciudad">
      <label class="muted">Fecha de nacimiento (solo mayores de 18)</label>
      <input id="birth" type="date">
      <label class="check"><input type="checkbox" id="rules"><span>Soy mayor de 18 años y acepto las reglas:
      prohibido contenido de menores, sin consentimiento o ilegal. Quien lo suba pierde su cuenta y se reporta.</span></label>
      <button style="width:100%" onclick="verify()">Entrar — 1 día gratis</button>
    </div></div>
    ${installButton()}
    <p class="center muted"><a href="#" onclick="founderView();return false">Soy el fundador</a></p>`);
}
window.rulesView = async () => {
  shell(`<h2>Reglas</h2><div class="card"><div id="rulesList" class="muted">Cargando…</div></div>
    <p class="center"><a href="#" onclick="render();return false">Volver</a></p>`);
  const d = await api("/api/rules").catch(() => ({ rules: [] }));
  document.getElementById("rulesList").innerHTML = d.rules.map(r => `<p>• ${esc(r)}</p>`).join("");
};
window.requestCode = async () => {
  try { const d = await api("/api/auth/request-code", { method: "POST", body: { email: document.getElementById("email").value } });
    document.getElementById("codeBox").style.display = "block";
    if (d.devCode) document.getElementById("code").value = d.devCode;
  } catch (e) { loginView(e.message); }
};
window.verify = async () => {
  try { const d = await api("/api/auth/verify", { method: "POST", body: {
      email: document.getElementById("email").value, code: document.getElementById("code").value,
      name: document.getElementById("name").value, city: document.getElementById("city").value,
      birthDate: document.getElementById("birth").value, acceptRules: document.getElementById("rules").checked } });
    saveToken(d.token); me = d.user; view = d.isNew ? "welcome" : "feed"; render();
  } catch (e) { alert(e.message); }
};
window.founderView = () => shell(`<h2>Fundador</h2><div class="card">
  <input id="pin" type="password" inputmode="numeric" placeholder="Tu PIN">
  <button style="width:100%" onclick="founderLogin()">Entrar</button>
  <p class="muted">¿Primera vez? Reclama tu acceso:</p>
  <input id="fcode" placeholder="Código de fundador"><input id="femail" placeholder="Tu correo">
  <input id="fpin" type="password" inputmode="numeric" placeholder="Crea tu PIN">
  <button class="ghost" style="width:100%" onclick="founderClaim()">Reclamar acceso total</button></div>
  <p class="center"><a href="#" onclick="render();return false">Volver</a></p>`);
window.founderLogin = async () => { try { const d = await api("/api/founder/login", { method: "POST", body: { pin: document.getElementById("pin").value } }); saveToken(d.token); me = d.user; render(); } catch (e) { alert(e.message); } };
window.founderClaim = async () => { try { const d = await api("/api/founder/claim", { method: "POST", body: {
  code: document.getElementById("fcode").value, email: document.getElementById("femail").value, pin: document.getElementById("fpin").value } }); saveToken(d.token); me = d.user; render(); } catch (e) { alert(e.message); } };


// ---------- Bienvenida: agrega a todos los ya registrados ----------
async function welcomeView() {
  const d = await api("/api/people").catch(() => ({ people: [] }));
  const pending = d.people.filter(u => !u.isFriend && !u.sent && !u.received);
  shell(`<h1>¡Bienvenido a La Plaza, ${esc(me.name.split(" ")[0])}! 🎉</h1>
    <p>Ya hay <b>${d.people.length}</b> vecino${d.people.length === 1 ? "" : "s"} registrado${d.people.length === 1 ? "" : "s"} en La Plaza.
    Agrégalos a todos como amigos, sin importar de dónde sean.</p>
    ${pending.length ? `<button style="width:100%" onclick="addAllFriends()">➕ Agregar a todos (${pending.length})</button>` : ""}
    <div style="margin-top:12px">` +
    (d.people.map(u => `<div class="card person">
      <div onclick="openProfile(${u.id})" style="cursor:pointer">${avatar(u.name, u.photoMediaId, u.id, u.profileVideoMediaId)}</div>
      <div class="grow"><b onclick="openProfile(${u.id})" style="cursor:pointer">${esc(u.name)}</b>
      ${u.founder ? '<span class="badge">FUNDADOR</span>' : u.premium ? '<span class="badge">PREMIUM</span>' : ""}
      <div class="muted">${esc(u.city)} ${esc(u.bio)}</div></div>
      ${u.isFriend ? `<span class="muted">✓ Amigos</span>`
        : u.received ? `<button class="small" onclick="acceptFriendWelcome(${u.id})">Aceptar</button>`
        : u.sent ? `<span class="muted">Solicitud enviada ✓</span>`
        : `<button class="small" onclick="addFriendWelcome(${u.id})">➕ Agregar</button>`}
    </div>`).join("")
    || '<div class="card muted">Eres el primero en La Plaza. Invita a tus amigos.</div>') +
    `</div>
    <button class="ghost" style="width:100%" onclick="go('feed')">Ir a mi muro 🏠</button>`);
}
window.addFriendWelcome = async id => { await api(`/api/friends/${id}/request`, { method: "POST", body: {} }); render(); };
window.acceptFriendWelcome = async id => { await api(`/api/friends/${id}/accept`, { method: "POST", body: {} }); render(); };
window.addAllFriends = async () => {
  const d = await api("/api/friends/add-all", { method: "POST", body: {} });
  alert(d.sent ? `✅ Solicitud enviada a ${d.sent} vecino${d.sent === 1 ? "" : "s"}.` : "Ya los agregaste a todos.");
  render();
};

// ---------- Muro / Noticias ----------
const payGate = (id, p) => p && p.creatorId ? `<div class="covered">🔞 Solo suscriptores<br>
  <b>Suscríbete por $${p.creatorPrice} al mes para seguir viendo</b><br>
  <button class="small" onclick="subscribeCreator(${p.creatorId},${id})">Suscribirme $${p.creatorPrice}</button>
  <div id="paybox-${id}"></div></div>`
 : `<div class="covered">🔞 Contenido de adultos<br>
  <b>Paga Premium $69 los primeros 2 meses, después $119 para seguir viendo</b><br>
  <button class="small" onclick="payBox(${id})">Pagar Premium</button>
  <div id="paybox-${id}"></div></div>`;
function postCard(p) { lastPosts[p.id] = p;
  const media = p.covered ? (p.previewUsed ? payGate(p.id, p)
      : `<div class="covered">🔞 Contenido de adultos<br>
         <button class="small" onclick="previewPost(${p.id})">Vista previa de 1 segundo</button>
         <div class="muted">Una sola vez. Después, ${p.creatorId ? "suscripción a la creadora" : "Premium $69 los primeros 2 meses, después $119"}.</div></div>`)
    : p.mediaId ? (String(p.mediaMime).startsWith("video")
        ? `<video ${ndv()} class="post-media" src="/media/${p.mediaId}" controls playsinline></video>`
        : `<img ${nd()} class="post-media" src="/media/${p.mediaId}" alt="">`) : "";
  return `<article class="card post">
    <div class="post-head">
      <div onclick="openProfile(${p.authorId})" style="cursor:pointer">${avatar(p.authorName, p.authorPhoto, p.authorId, p.authorProfileVideo)}</div>
      <div class="who">
        <div class="name" onclick="openProfile(${p.authorId})">${esc(p.authorName)} ${p.authorPremium ? '<span class="badge">PREMIUM</span>' : ""}</div>
        <div class="when">${timeAgo(p.createdAt)}${p.groupName ? " · " + esc(p.groupName) : ""} · 🌎${p.adult ? " · 🔞 adultos" : ""}</div>
      </div>
      ${p.authorId === me.id || me.founder ? `<button class="ghost small" onclick="deletePost(${p.id})">Borrar</button>` : ""}
    </div>
    <div id="post-media-${p.id}">${p.body ? `<div class="post-body">${esc(p.body)}</div>` : ""}${media}</div>
    <div class="post-counts"><span>${p.likes ? `❤️ ${p.likes}` : ""}</span>
      <span>${p.comments ? `${p.comments} comentario${p.comments === 1 ? "" : "s"}` : ""}</span></div>
    <div class="post-actions">
      <button class="${p.likedByMe ? "liked" : ""}" onclick="likePost(${p.id})">${p.likedByMe ? "❤️" : "🤍"} Me gusta</button>
      <button onclick="toggleComments(${p.id})">💬 Comentar</button>
      <button onclick="sharePost(${p.id})">↗ Compartir</button>
      <button class="report" title="Reportar" onclick="reportTarget('post',${p.id})">🚩</button>
    </div><div id="comments-${p.id}"></div></article>`;
}
async function feedView() {
  shell(`<p class="muted">Cargando tu muro…</p>`);
  const [feed, stories] = await Promise.all([
    api(`/api/feed?scope=${scope}${groupOpen ? "&groupId=" + groupOpen : ""}`),
    api("/api/stories").catch(() => ({ stories: [] }))]);
  lastStories = stories.stories || [];
  shell(`
    <input id="storyFile" type="file" accept="image/*,video/*" style="display:none" onchange="publishStoryFile(this)">
    <div class="stories">
      <div class="story create" onclick="document.getElementById('storyFile').click()">
        <div class="photo">${me.profileVideoMediaId ? `<video ${ndv()} src="/media/${me.profileVideoMediaId}" ${me.photoMediaId ? `poster="/media/${me.photoMediaId}"` : ""} autoplay muted loop ontimeupdate="if(this.currentTime>=99){this.currentTime=0;this.play().catch(()=>{})}" playsinline preload="metadata"></video>` : me.photoMediaId ? `<img ${nd()} src="/media/${me.photoMediaId}" alt="">` : "👤"}</div>
        <div class="plus">+</div><div class="label">Crear historia</div>
      </div>
      ${lastStories.map(st => `<div class="story" onclick="openStory(${st.id})" title="Ver historia de ${esc(st.authorName)}">
        ${st.covered ? `<div style="height:100%;display:flex;align-items:center;justify-content:center;font-size:34px">🔞</div>`
          : st.mediaId && String(st.mediaMime).startsWith("image") ? `<img ${nd()} src="/media/${st.mediaId}" alt="">`
          : st.mediaId && String(st.mediaMime).startsWith("video") ? `<video ${ndv()} src="/media/${st.mediaId}" muted playsinline preload="metadata"></video>`
          : `<div style="height:100%;display:flex;align-items:center;justify-content:center;padding:14px;text-align:center">${esc(st.body)}</div>`}
        <div class="savatar">${st.authorProfileVideo ? `<video ${ndv()} src="/media/${st.authorProfileVideo}" ${st.authorPhoto ? `poster="/media/${st.authorPhoto}"` : ""} autoplay muted loop ontimeupdate="if(this.currentTime>=99){this.currentTime=0;this.play().catch(()=>{})}" playsinline preload="metadata"></video>` : st.authorPhoto ? `<img ${nd()} src="/media/${st.authorPhoto}" alt="">` : esc((st.authorName || "?")[0].toUpperCase())}</div>
        <div class="sname">${esc(st.authorName)}</div></div>`).join("")}
    </div>
    <div class="composer">
      <div class="row"><div onclick="openProfile(${me.id})" style="cursor:pointer">${avatar(me.name, me.photoMediaId, me.id, me.profileVideoMediaId)}</div>
      <textarea id="postBody" rows="1" class="grow" placeholder="¿Qué estás pensando, ${esc(me.name.split(" ")[0])}?"></textarea></div>
      <input id="postFile" type="file" accept="image/*,video/*" style="display:none"
        onchange="document.getElementById('fileName').textContent=this.files[0]?'📎 '+this.files[0].name:''">
      <div id="fileName" class="muted"></div>
      <label class="check"><input type="checkbox" id="postAdult"><span>🔞 Es contenido de adultos (va tapado: gratis ven 1 segundo una vez, Premium sin límite)</span></label>
      <label class="check"><input type="checkbox" id="postCreator"><span>💎 Solo para mis suscriptores (${me.founder ? "fundador: recibes el 100%, sin comisión" : "creadoras verificadas: tú recibes 79%"})</span></label>
      <div class="opts">
        <button class="ghost small" onclick="document.getElementById('postFile').click()">🖼️ Foto/video</button>
        <button class="ghost small" onclick="publishStory()">⏱️ Historia 24 h</button>
        <div class="grow"></div>
        <button onclick="publish()">Publicar</button>
      </div>
    </div>
    <div class="chips">
      <button class="${scope === "public" ? "" : "ghost"} small" onclick="scope='public';render()">🌎 Muro público</button>
      <button class="${scope === "friends" ? "" : "ghost"} small" onclick="scope='friends';render()">👥 Mis amigos</button></div>
    ${feed.posts.map(postCard).join("") || '<div class="card center muted">Todavía no hay publicaciones. Sé el primero.</div>'}`);
}
window.publish = async () => {
  try { const file = document.getElementById("postFile").files[0];
    await api("/api/posts", { method: "POST", body: { body: document.getElementById("postBody").value,
      adult: document.getElementById("postAdult")?.checked === true,
      creatorOnly: document.getElementById("postCreator")?.checked === true, groupId: groupOpen,
      dataUrl: file ? await fileToDataUrl(file) : null } }); render();
  } catch (e) { alert(e.message); }
};
window.publishStory = async () => {
  try { const file = document.getElementById("postFile").files[0];
    await api("/api/stories", { method: "POST", body: { body: document.getElementById("postBody").value,
      adult: document.getElementById("postAdult")?.checked === true, dataUrl: file ? await fileToDataUrl(file) : null } });
    view = "feed"; await render(); window.scrollTo({ top: 0, behavior: "smooth" });
    alert("✅ Historia publicada. Se ve arriba en el muro por 24 horas.");
  } catch (e) { alert(e.message); }
};
window.publishStoryFile = async input => {
  const file = input.files && input.files[0];
  if (!file) return;
  try {
    await api("/api/stories", { method: "POST", body: {
      body: document.getElementById("postBody")?.value || "",
      adult: document.getElementById("postAdult")?.checked === true,
      dataUrl: await fileToDataUrl(file) } });
    view = "feed"; await render(); window.scrollTo({ top: 0, behavior: "smooth" });
    alert("✅ Historia publicada. Se ve arriba en el muro por 24 horas.");
  } catch (e) { alert("No se pudo publicar la historia: " + e.message); }
  finally { input.value = ""; }
};
window.openStoryByAuthor = async (event, authorId) => {
  if (event) { event.preventDefault(); event.stopPropagation(); }
  if (!lastStories.some(st => st.authorId === authorId))
    lastStories = (await api("/api/stories").catch(() => ({ stories: [] }))).stories || [];
  const story = lastStories.find(st => st.authorId === authorId);
  if (story) openStory(story.id);
};
window.openStory = id => {
  const index = lastStories.findIndex(st => st.id === id);
  if (index < 0) return;
  const st = lastStories[index];
  let viewer = document.getElementById("storyViewer");
  if (!viewer) { viewer = document.createElement("div"); viewer.id = "storyViewer"; document.body.appendChild(viewer); }
  const media = st.covered
    ? `<div class="story-covered">🔞<br><b>Contenido de adultos</b><br><span>Con Premium lo ves sin límite.</span></div>`
    : st.mediaId && String(st.mediaMime).startsWith("video")
      ? `<video ${ndv()} class="story-view-media" src="/media/${st.mediaId}" controls autoplay playsinline></video>`
      : st.mediaId
        ? `<img ${nd()} class="story-view-media" src="/media/${st.mediaId}" alt="">`
        : `<div class="story-view-text">${esc(st.body)}</div>`;
  viewer.innerHTML = `<div class="story-viewer" onclick="if(event.target===this)closeStory()">
    <div class="story-view-card">
      <div class="story-view-head">
        <div class="avatar has-story">${st.authorProfileVideo ? `<video ${ndv()} src="/media/${st.authorProfileVideo}" ${st.authorPhoto ? `poster="/media/${st.authorPhoto}"` : ""} autoplay muted loop ontimeupdate="if(this.currentTime>=99){this.currentTime=0;this.play().catch(()=>{})}" playsinline preload="metadata"></video>` : st.authorPhoto ? `<img ${nd()} src="/media/${st.authorPhoto}" alt="">` : esc((st.authorName || "?")[0].toUpperCase())}</div>
        <div class="grow"><b>${esc(st.authorName)}</b><div class="muted">${timeAgo(st.createdAt)} · Historia 24 h</div></div>
        ${st.authorId === me.id || me.founder ? `<button class="ghost small" onclick="deleteStory(${st.id})" title="Borrar historia">🗑️ Borrar</button>` : ""}
        <button class="ghost small" onclick="closeStory()" aria-label="Cerrar">✕</button>
      </div>
      ${media}
      ${st.body && st.mediaId && !st.covered ? `<p class="story-view-caption">${esc(st.body)}</p>` : ""}
      <div class="story-view-nav">
        <button class="ghost small" ${index === 0 ? "disabled" : ""} onclick="openStory(${lastStories[index - 1]?.id || 0})">‹ Anterior</button>
        <span class="muted">${index + 1} de ${lastStories.length}</span>
        <button class="ghost small" ${index === lastStories.length - 1 ? "disabled" : ""} onclick="openStory(${lastStories[index + 1]?.id || 0})">Siguiente ›</button>
      </div>
    </div>
  </div>`;
  document.body.style.overflow = "hidden";
};
window.closeStory = () => {
  const viewer = document.getElementById("storyViewer");
  if (viewer) viewer.innerHTML = "";
  document.body.style.overflow = "";
};
window.deleteStory = async id => {
  if (!confirm("¿Borrar esta historia? Ya no se verá.")) return;
  try {
    await api(`/api/stories/${id}`, { method: "DELETE" });
    const index = lastStories.findIndex(st => st.id === id);
    lastStories = lastStories.filter(st => st.id !== id);
    if (lastStories.length) openStory(lastStories[Math.min(Math.max(index, 0), lastStories.length - 1)].id);
    else closeStory();
    render();
  } catch (e) { alert(e.message); }
};
window.likePost = async id => { await api(`/api/posts/${id}/like`, { method: "POST", body: {} }); render(); };
window.sharePost = async id => { await api(`/api/posts/${id}/share`, { method: "POST", body: {} }); alert("Compartido en tu muro."); render(); };
window.deletePost = async id => { if (confirm("¿Borrar esta publicación?")) { await api(`/api/posts/${id}`, { method: "DELETE" }); render(); } };
window.toggleComments = async id => {
  const box = document.getElementById("comments-" + id);
  const d = await api(`/api/posts/${id}/comments`);
  box.innerHTML = d.comments.map(c => `<div class="comment">
      <div onclick="openProfile(${c.authorId})" style="cursor:pointer">${avatar(c.authorName, c.authorPhoto, c.authorId, c.authorProfileVideo)}</div>
      <div class="bubble"><b onclick="openProfile(${c.authorId})" style="cursor:pointer">${esc(c.authorName)}</b>${esc(c.body)}
      <div class="muted">${timeAgo(c.createdAt)}</div></div></div>`).join("") +
    `<div class="comment-form">${avatar(me.name, me.photoMediaId)}
     <input id="comment-${id}" placeholder="Escribe un comentario…"
       onkeydown="if(event.key==='Enter')sendComment(${id})">
     <button class="small" onclick="sendComment(${id})">Enviar</button></div>`;
};
window.sendComment = async id => { await api(`/api/posts/${id}/comments`, { method: "POST",
  body: { body: document.getElementById("comment-" + id).value } }); toggleComments(id); };
window.previewPost = async id => {
  const box = document.getElementById("post-media-" + id);
  try {
    const d = await api(`/api/posts/${id}/preview`, { method: "POST", body: {} });
    const media = d.mediaId ? (String(d.mediaMime).startsWith("video")
      ? `<video ${ndv()} class="post-media" src="/media/${d.mediaId}" autoplay muted playsinline></video>`
      : `<img ${nd()} class="post-media" src="/media/${d.mediaId}" alt="">`) : "";
    box.innerHTML = `${d.body ? `<p>${esc(d.body)}</p>` : ""}${media}`;
    if (!d.unlimited) setTimeout(() => { box.innerHTML = payGate(id, lastPosts[id]); }, 1000);
  } catch (e) { box.innerHTML = payGate(id, lastPosts[id]); }
};
window.payBox = async id => {
  const box = document.getElementById("paybox-" + id);
  const prem = await api("/api/premium").catch(() => ({}));
  box.innerHTML = `${prem.clabe ? `<p>Transferencia: <b>$${prem.price || 69}</b> a la CLABE <b>${esc(prem.clabe)}</b>,
      concepto solo <b>plaza</b>.</p>
      <button class="ghost small" onclick="navigator.clipboard.writeText('${esc(prem.clabe)}');alert('CLABE copiada')">Copiar CLABE</button>` : ""}
    ${prem.cardAvailable ? `<button class="small" onclick="payCard()">Pagar con tarjeta $${prem.priceCard || 76}</button>` : ""}
    ${prem.stripeLink ? `<p><a href="${esc(prem.stripeLink)}">Pagar con tarjeta</a></p>` : ""}
    <p class="muted">Al detectarse tu pago se activa solo y ves todo sin límite.</p>`;
};
window.reportTarget = async (type, id) => {
  const reason = prompt("¿Por qué lo reportas? (menores, sin consentimiento, ilegal, spam…)");
  if (!reason) return;
  const d = await api("/api/reports", { method: "POST", body: { targetType: type, targetId: id, reason } });
  alert(d.message); render();
};

// ---------- Gente / amigos ----------
async function peopleView() {
  const d = await api("/api/people" + (nearbyOnly ? "?nearby=1" : ""));
  shell(`<h2>Gente en La Plaza</h2>
    <div class="chips">
      <button class="${nearbyOnly ? "ghost" : ""} small" onclick="nearbyOnly=false;render()">👥 Todos</button>
      <button class="${nearbyOnly ? "" : "ghost"} small" onclick="nearbyOnly=true;render()">📍 Gente cercana</button>
      <button class="ghost small" onclick="shareLocation()">📍 Compartir mi ubicación</button>
      <button class="ghost small" onclick="addAllFriends()">➕ Agregar a todos</button>
    </div>
    ${nearbyOnly && !d.hasLocation ? '<div class="card muted">Toca «Compartir mi ubicación» para ver quién está cerca. Se guarda redondeada a ~1 km, nunca exacta.</div>' : ""}` + (d.people.map(u => `<div class="card person">
    <div onclick="openProfile(${u.id})" style="cursor:pointer">${avatar(u.name, u.photoMediaId, u.id, u.profileVideoMediaId)}</div>
    <div class="grow"><b onclick="openProfile(${u.id})" style="cursor:pointer">${esc(u.name)}</b> ${u.premium ? '<span class="badge">PREMIUM</span>' : ""}
    <div class="muted">${esc(u.city)}${u.distanceKm != null ? ` · 📍 a ${u.distanceKm} km` : ""} ${esc(u.bio)}</div></div>
    ${u.isFriend ? `<button class="small" onclick="openChat(${u.id},'${esc(u.name)}')">Mensaje</button>`
      : u.received ? `<button class="small" onclick="acceptFriend(${u.id})">Aceptar</button>`
      : u.sent ? `<span class="muted">Solicitud enviada</span>`
      : `<button class="small" onclick="addFriend(${u.id})">Agregar</button>`}
    <button class="small" onclick="startVideoCall(${u.id},'${esc(u.name)}')">📹 Videollamada</button>
    <button class="ghost small" onclick="blockUser(${u.id})">Bloquear</button>
    <button class="ghost small" onclick="reportTarget('user',${u.id})">🚩</button></div>`).join("")
    || '<div class="card muted">Todavía no hay más gente. Invita a tus amigos.</div>'));
}
window.shareLocation = () => {
  if (!navigator.geolocation) return alert("Tu teléfono no comparte ubicación aquí.");
  navigator.geolocation.getCurrentPosition(async pos => {
    try { await api("/api/me/location", { method: "POST",
      body: { lat: pos.coords.latitude, lng: pos.coords.longitude } });
      nearbyOnly = true; alert("✅ Ubicación guardada (redondeada a ~1 km)."); render();
    } catch (e) { alert(e.message); }
  }, () => alert("No diste permiso de ubicación. Puedes seguir usando La Plaza sin compartirla."));
};
window.addFriend = async id => { await api(`/api/friends/${id}/request`, { method: "POST", body: {} }); render(); };
window.acceptFriend = async id => { await api(`/api/friends/${id}/accept`, { method: "POST", body: {} }); render(); };
window.blockUser = async id => { if (confirm("¿Bloquear a esta persona? No la verás ni te podrá escribir."))
  { await api(`/api/blocks/${id}`, { method: "POST", body: {} }); render(); } };

// ---------- Grupos ----------
async function groupsView() {
  if (groupOpen) { view = "feed"; return feedView(); }
  const d = await api("/api/groups");
  shell(`<h2>Grupos</h2><div class="card"><input id="gName" placeholder="Nombre del grupo">
    <input id="gDesc" placeholder="¿De qué es?"><button onclick="createGroup()">Crear grupo</button></div>` +
    d.groups.map(g => `<div class="card"><b>${esc(g.name)}</b><div class="muted">${esc(g.description)} · ${g.members} miembros</div>
      <div class="actions">${g.joined
        ? `<button class="small" onclick="groupOpen=${g.id};render()">Ver publicaciones</button>`
        : `<button class="small" onclick="joinGroup(${g.id})">Unirme</button>`}</div></div>`).join(""));
}
window.createGroup = async () => { await api("/api/groups", { method: "POST",
  body: { name: document.getElementById("gName").value, description: document.getElementById("gDesc").value } }); render(); };
window.joinGroup = async id => { await api(`/api/groups/${id}/join`, { method: "POST", body: {} }); render(); };

// ---------- Mensajes ----------
async function messagesView() {
  if (chatWith) return chatView();
  const d = await api("/api/messages");
  shell(`<h2>Mensajes</h2>` + (d.chats.map(c => `<div class="card" onclick="openChat(${c.userId},'${esc(c.name)}')">
    <b>${esc(c.name)}</b><div class="muted">${esc(c.last)}</div></div>`).join("")
    || '<div class="card muted">Sin mensajes. Agrega amigos en Gente y escríbeles.</div>'));
}
window.openChat = (id, name) => { chatWith = { id, name }; view = "messages"; render(); };
async function chatView() {
  const d = await api(`/api/messages/${chatWith.id}`);
  shell(`<div class="row"><h2 class="grow">${esc(chatWith.name)}</h2>
    <button class="small" onclick="startVideoCall(${chatWith.id},'${esc(chatWith.name)}')">📹 Videollamada</button></div>` + d.messages.map(m =>
    `<div class="msg ${m.mine ? "mine" : ""}">${esc(m.body)}
     ${m.locked ? `<div class="covered">🔞 Mensaje pagado<br><b>$${m.price} para destaparlo</b><br>
       <button class="small" onclick="unlockMsg(${m.id})">Pagar $${m.price}</button><div id="unlock-${m.id}"></div></div>`
       : m.mediaId ? (String(m.mediaMime).startsWith("video")
         ? `<video ${ndv()} class="post-media" src="/media/${m.mediaId}" controls playsinline></video>`
         : `<img ${nd()} class="post-media" src="/media/${m.mediaId}" alt="">`) : ""}</div>`).join("") +
    (d.canReply === false
      ? `<div class="card muted">🔒 ${esc(chatWith.name)} puede enviarte mensajes, pero solo puedes responderle si te acepta como amigo o te escribe directamente.</div>`
      : `<div class="row"><input id="msgBody" placeholder="Escribe un mensaje">
     <button onclick="sendMsg()">Enviar</button></div>`));
}
window.sendMsg = async () => { try { await api(`/api/messages/${chatWith.id}`, { method: "POST",
  body: { body: document.getElementById("msgBody").value } }); render(); } catch (e) { alert(e.message); } };

// ---------- Videollamadas (WebRTC) ----------
// Entre todos los usuarios; al fundador solo quien él acepte (lo valida
// el servidor). Señalización propia por sondeo; audio/video directo
// entre teléfonos con STUN público.
let callState = null, callPollTimer = null, incomingTimer = null, seenIncoming = new Set();
const RTC_CONFIG = { iceServers: [{ urls: "stun:stun.l.google.com:19302" }, { urls: "stun:stun1.l.google.com:19302" }] };
function callOverlay(title, status) {
  let el = document.getElementById("callOverlay");
  if (!el) { el = document.createElement("div"); el.id = "callOverlay"; el.className = "call-overlay"; document.body.appendChild(el); }
  el.innerHTML = `<div class="call-card">
    <h2>📹 ${esc(title)}</h2><p class="muted" id="callStatus">${esc(status)}</p>
    <video ${ndv()} id="remoteVideo" class="call-remote" autoplay playsinline></video>
    <video ${ndv()} id="localVideo" class="call-local" autoplay muted playsinline></video>
    <div class="row" style="justify-content:center;margin-top:12px">
      <button class="ghost" onclick="toggleCallMute()" id="muteBtn">🔇 Silenciar</button>
      <button class="ghost" onclick="toggleCallCam()" id="camBtn">📷 Apagar cámara</button>
      <button class="ghost" onclick="flipCallCamera()" id="flipCamBtn">🔄 Cambiar cámara</button>
      <button style="background:#dc2626" onclick="hangUpCall()">📞 Colgar</button>
    </div></div>`;
  return el;
}
function closeCallOverlay() { document.getElementById("callOverlay")?.remove(); }
function setCallStatus(t) { const el = document.getElementById("callStatus"); if (el) el.textContent = t; }
async function setupPeer(callId) {
  const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user" }, audio: true });
  const pc = new RTCPeerConnection(RTC_CONFIG);
  stream.getTracks().forEach(t => pc.addTrack(t, stream));
  pc.ontrack = e => { const v = document.getElementById("remoteVideo"); if (v && e.streams[0]) v.srcObject = e.streams[0]; setCallStatus("En llamada"); };
  pc.onicecandidate = e => { if (e.candidate)
    api(`/api/calls/${callId}/ice`, { method: "POST", body: { candidate: e.candidate.toJSON() } }).catch(() => {}); };
  pc.onconnectionstatechange = () => {
    if (["disconnected", "failed", "closed"].includes(pc.connectionState) && callState) setCallStatus("Conexión perdida…");
  };
  callState = { callId, pc, stream, answered: false, facing: "user" };
  const lv = document.getElementById("localVideo"); if (lv) lv.srcObject = stream;
  clearInterval(callPollTimer);
  callPollTimer = setInterval(pollCallState, 1500);
  return pc;
}
async function pollCallState() {
  if (!callState) return;
  try {
    const d = await api(`/api/calls/${callState.callId}/state`);
    if (d.answer && !callState.answered) {
      callState.answered = true;
      await callState.pc.setRemoteDescription(new RTCSessionDescription(d.answer));
      setCallStatus("Conectando…");
    }
    for (const cand of d.ice || []) {
      try { await callState.pc.addIceCandidate(new RTCIceCandidate(cand)); } catch {}
    }
    if (["rejected", "cancelled", "ended"].includes(d.status)) {
      const msg = d.status === "rejected" ? "Llamada rechazada." : "Llamada terminada.";
      endCallLocal(); alert(msg);
    }
  } catch { /* llamada vencida o sin señal: se sigue intentando */ }
}
function endCallLocal() {
  clearInterval(callPollTimer); callPollTimer = null;
  if (callState) {
    callState.stream?.getTracks().forEach(t => t.stop());
    try { callState.pc.close(); } catch {}
    callState = null;
  }
  closeCallOverlay();
}
window.startVideoCall = async (userId, name) => {
  if (callState) return alert("Ya estás en una videollamada.");
  if (!navigator.mediaDevices?.getUserMedia) return alert("Tu teléfono no permite videollamadas aquí.");
  callOverlay(name, "Llamando…");
  try {
    // Primero se crea la llamada con una oferta temporal no: se genera la
    // oferta real y luego se registra; el id llega del servidor.
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user" }, audio: true });
    const pc = new RTCPeerConnection(RTC_CONFIG);
    stream.getTracks().forEach(t => pc.addTrack(t, stream));
    const lv = document.getElementById("localVideo"); if (lv) lv.srcObject = stream;
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    let created;
    try {
      created = await api("/api/calls", { method: "POST", body: { toUserId: userId, offer: pc.localDescription.toJSON() } });
    } catch (e) {
      stream.getTracks().forEach(t => t.stop()); pc.close(); closeCallOverlay();
      return alert(e.message);
    }
    // Reusar la conexión ya creada con la oferta enviada.
    callState = { callId: created.callId, pc, stream, answered: false, facing: "user" };
    pc.ontrack = e => { const v = document.getElementById("remoteVideo"); if (v && e.streams[0]) v.srcObject = e.streams[0]; setCallStatus("En llamada"); };
    pc.onicecandidate = e => { if (e.candidate)
      api(`/api/calls/${created.callId}/ice`, { method: "POST", body: { candidate: e.candidate.toJSON() } }).catch(() => {}); };
    clearInterval(callPollTimer);
    callPollTimer = setInterval(pollCallState, 1500);
    setCallStatus("Llamando… esperando que conteste");
  } catch (e) {
    endCallLocal();
    alert("No se pudo iniciar la videollamada. Revisa el permiso de cámara y micrófono.");
  }
};
window.acceptVideoCall = async (callId, fromName) => {
  document.getElementById("incomingCall")?.remove();
  if (callState) return;
  const incoming = window._incomingCall;
  if (!incoming || incoming.callId !== callId) return;
  callOverlay(fromName, "Conectando…");
  try {
    const pc = await setupPeer(callId);
    await pc.setRemoteDescription(new RTCSessionDescription(incoming.offer));
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    callState.answered = true;
    await api(`/api/calls/${callId}/answer`, { method: "POST", body: { answer: pc.localDescription.toJSON() } });
    setCallStatus("En llamada");
  } catch {
    endCallLocal();
    alert("No se pudo contestar. Revisa el permiso de cámara y micrófono.");
  }
};
window.rejectVideoCall = async (callId) => {
  document.getElementById("incomingCall")?.remove();
  try { await api(`/api/calls/${callId}/end`, { method: "POST", body: { action: "reject" } }); } catch {}
};
window.hangUpCall = async () => {
  if (!callState) return closeCallOverlay();
  const id = callState.callId;
  try { await api(`/api/calls/${id}/end`, { method: "POST", body: { action: "hangup" } }); } catch {}
  endCallLocal();
};
window.toggleCallMute = () => {
  const t = callState?.stream?.getAudioTracks()[0]; if (!t) return;
  t.enabled = !t.enabled;
  const b = document.getElementById("muteBtn"); if (b) b.textContent = t.enabled ? "🔇 Silenciar" : "🔊 Activar micrófono";
};
window.toggleCallCam = () => {
  const t = callState?.stream?.getVideoTracks()[0]; if (!t) return;
  t.enabled = !t.enabled;
  const b = document.getElementById("camBtn"); if (b) b.textContent = t.enabled ? "📷 Apagar cámara" : "📷 Encender cámara";
};
// Alternar cámara frontal/trasera sin cortar la llamada.
// iPhone (Safari/PWA): facingMode a veces devuelve la misma cámara, así
// que se enumeran los dispositivos y se pide la otra por deviceId exacto.
// Si aun así no la entrega, se detiene primero la pista actual (iOS no
// siempre abre la segunda cámara con la primera activa) y se reintenta;
// si todo falla se restaura la cámara anterior y se muestra el error real.
window.flipCallCamera = async () => {
  if (!callState || callState.flipping) return;
  if (!navigator.mediaDevices?.getUserMedia) return alert("Tu teléfono no permite cambiar de cámara aquí.");
  const next = callState.facing === "environment" ? "user" : "environment";
  const oldTrack = callState.stream.getVideoTracks()[0];
  const oldSettings = oldTrack?.getSettings?.() || {};
  const oldDeviceId = oldSettings.deviceId || "";
  const wasEnabled = oldTrack ? oldTrack.enabled : true;
  callState.flipping = true;
  const btn = document.getElementById("flipCamBtn"); if (btn) btn.disabled = true;
  setCallStatus(next === "environment" ? "Cambiando a cámara trasera…" : "Cambiando a cámara frontal…");
  const errors = [];
  const note = e => { if (e) errors.push(`${e.name || "Error"}: ${e.message || e}`); };
  const isOther = track => {
    const st = track.getSettings?.() || {};
    if (st.deviceId && oldDeviceId) return st.deviceId !== oldDeviceId;
    if (st.facingMode) return st.facingMode === next;
    return true; // iOS a veces no reporta ni deviceId ni facingMode
  };
  const tryGet = async constraints => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: constraints, audio: false });
      const track = stream.getVideoTracks()[0];
      if (!track) { note(new Error("sin pista de video")); return null; }
      if (!isOther(track)) { track.stop(); note(new Error("el teléfono devolvió la misma cámara")); return null; }
      return track;
    } catch (e) { note(e); return null; }
  };
  try {
    // 1) Enumerar cámaras y pedir la otra por deviceId exacto,
    //    prefiriendo la etiqueta que coincide (Front/Back, frontal/trasera).
    let devices = [];
    try { devices = (await navigator.mediaDevices.enumerateDevices()).filter(d => d.kind === "videoinput" && d.deviceId); }
    catch (e) { note(e); }
    const wantBack = next === "environment";
    const labelScore = d => {
      const l = (d.label || "").toLowerCase();
      const back = /back|rear|environment|trasera|posterior/.test(l);
      const front = /front|user|frontal|delantera|face/.test(l);
      return (wantBack ? back : front) ? 0 : (wantBack ? front : back) ? 2 : 1;
    };
    const candidates = devices.filter(d => d.deviceId !== oldDeviceId)
      .sort((a, b) => labelScore(a) - labelScore(b));
    let newTrack = null;
    for (const d of candidates) {
      newTrack = await tryGet({ deviceId: { exact: d.deviceId } });
      if (newTrack) break;
    }
    // 2) Por facingMode exacto.
    if (!newTrack) newTrack = await tryGet({ facingMode: { exact: next } });
    // 3) iOS: detener la pista actual y reintentar (deviceId y facingMode).
    let oldStopped = false;
    if (!newTrack && oldTrack) {
      oldTrack.stop(); oldStopped = true;
      for (const d of candidates) {
        newTrack = await tryGet({ deviceId: { exact: d.deviceId } });
        if (newTrack) break;
      }
      if (!newTrack) newTrack = await tryGet({ facingMode: { exact: next } });
      if (!newTrack) newTrack = await tryGet({ facingMode: next });
    }
    if (!newTrack) {
      // Restaurar la cámara anterior para no dejar la llamada sin video.
      if (oldStopped) {
        let restored = null;
        if (oldDeviceId) {
          try {
            const stream = await navigator.mediaDevices.getUserMedia(
              { video: { deviceId: { exact: oldDeviceId } }, audio: false });
            restored = stream.getVideoTracks()[0] || null;
          } catch (e) { note(e); }
        }
        if (!restored) {
          try {
            const stream = await navigator.mediaDevices.getUserMedia(
              { video: { facingMode: callState.facing || "user" }, audio: false });
            restored = stream.getVideoTracks()[0] || null;
          } catch (e) { note(e); }
        }
        if (restored) {
          restored.enabled = wasEnabled;
          const sender = callState.pc.getSenders().find(x => x.track && x.track.kind === "video")
            || callState.pc.getSenders().find(x => !x.track);
          if (sender) await sender.replaceTrack(restored).catch(note);
          if (oldTrack) callState.stream.removeTrack(oldTrack);
          callState.stream.addTrack(restored);
          const lv = document.getElementById("localVideo");
          if (lv) { lv.srcObject = null; lv.srcObject = callState.stream; lv.play?.().catch(() => {}); }
        }
      }
      throw new Error(errors[errors.length - 1] || "no se encontró otra cámara");
    }
    newTrack.enabled = wasEnabled;
    const sender = callState.pc.getSenders().find(x => x.track && x.track.kind === "video")
      || callState.pc.getSenders().find(x => !x.track);
    if (sender) await sender.replaceTrack(newTrack);
    if (oldTrack) { callState.stream.removeTrack(oldTrack); if (!oldStopped) oldTrack.stop(); }
    callState.stream.addTrack(newTrack);
    callState.facing = next;
    const lv = document.getElementById("localVideo");
    // iOS no refresca la vista si se reasigna el mismo stream: se limpia antes.
    if (lv) { lv.srcObject = null; lv.srcObject = callState.stream; lv.play?.().catch(() => {}); }
    setCallStatus(next === "environment" ? "Cámara trasera" : "Cámara frontal");
  } catch (e) {
    const detail = (e && (e.message || e.name)) || errors.join(" · ") || "error desconocido";
    setCallStatus("No se pudo cambiar de cámara");
    alert(`No se pudo cambiar de cámara.\nError: ${detail}`);
  } finally {
    if (callState) callState.flipping = false;
    if (btn) btn.disabled = false;
  }
};
// Llamada entrante: sondeo cada 3 segundos mientras hay sesión.
async function pollIncomingCalls() {
  if (!me || callState || document.hidden || document.getElementById("incomingCall")) return;
  try {
    const d = await api("/api/calls/incoming");
    const c = (d.incoming || []).find(x => !seenIncoming.has(x.callId));
    if (!c) return;
    seenIncoming.add(c.callId);
    window._incomingCall = c;
    const el = document.createElement("div");
    el.id = "incomingCall"; el.className = "call-overlay";
    el.innerHTML = `<div class="call-card center">
      <h2>📹 Videollamada entrante</h2>
      <p><b>${esc(c.fromName)}</b> te está llamando por video.</p>
      <div class="row" style="justify-content:center;margin-top:14px">
        <button style="background:#16a34a" onclick="acceptVideoCall('${c.callId}','${esc(c.fromName)}')">✅ Contestar</button>
        <button style="background:#dc2626" onclick="rejectVideoCall('${c.callId}')">❌ Rechazar</button>
      </div></div>`;
    document.body.appendChild(el);
    setTimeout(() => document.getElementById("incomingCall")?.remove(), 45000);
  } catch {}
}
function startCallPolling() {
  if (incomingTimer) return;
  incomingTimer = setInterval(pollIncomingCalls, 5000);
  pollIncomingCalls();
}

// ---------- Avisos ----------
async function alertsView() {
  const d = await api("/api/notifications");
  shell(`<h2>Avisos</h2><p class="muted">Aquí te llegan los avisos de mensajes y publicaciones nuevas de tus amigos. Activa los del teléfono para enterarte aunque la app esté cerrada.</p><button class="ghost small" onclick="enablePush()">🔔 Activar avisos en este teléfono</button>` +
    (d.notifications.map(n => `<div class="card">${esc(n.body)}<div class="muted">${new Date(n.createdAt).toLocaleString("es-MX")}</div></div>`).join("")
    || '<div class="card muted">Sin avisos.</div>'));
  if (me) me.unreadNotifications = 0;
  api("/api/notifications/read", { method: "POST", body: {} }).catch(() => {});
}
window.enablePush = async () => {
  try { const { vapidPublicKey } = await api("/api/push/key");
    if (!vapidPublicKey) return alert("Avisos push no configurados todavía.");
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true,
      applicationServerKey: Uint8Array.from(atob(vapidPublicKey.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0)) });
    await api("/api/push/subscribe", { method: "POST", body: { subscription: sub.toJSON() } });
    alert("Avisos activados.");
  } catch (e) { alert("No se pudieron activar: " + e.message); }
};

// ---------- Perfil / Premium / fundador ----------
const MONTHS = ["enero","febrero","marzo","abril","mayo","junio","julio","agosto","septiembre","octubre","noviembre","diciembre"];
const RELATIONSHIPS = ["Soltero/a","En una relación","Casado/a","Comprometido/a","Es complicado","Prefiero no decirlo"];
async function profileView() {
  const id = profileId || me.id;
  let d;
  try {
    const [profile, stories] = await Promise.all([
      api(`/api/profile/${id}`),
      api("/api/stories").catch(() => ({ stories: [] }))]);
    d = profile; lastStories = stories.stories || [];
  }
  catch (e) { shell(`<div class="card center">${esc(e.message)}</div>`); return; }
  const u = d.user, isMe = d.isMe, profileHasStory = hasActiveStory(u.id);
  if (isMe) me = { ...me, ...u };
  const info = [
    u.work && ["💼", `Trabaja en <b>${esc(u.work)}</b>`],
    u.studies && ["🎓", `Estudió en <b>${esc(u.studies)}</b>`],
    u.city && ["📍", `Vive en <b>${esc(u.city)}</b>`],
    u.relationship && ["❤️", `<b>${esc(u.relationship)}</b>`],
    u.birthdayDay && u.birthdayMonth && ["🎂", `Cumpleaños: <b>${u.birthdayDay} de ${MONTHS[u.birthdayMonth - 1]}</b>`],
  ].filter(Boolean);
  const tabContent = {
    posts: `
      ${info.length || isMe ? `<div class="card"><h3>Información</h3>
        <div class="info-list">${info.map(([ico, txt]) => `<div><span class="ico">${ico}</span><span>${txt}</span></div>`).join("")
          || '<p class="muted">Agrega tu trabajo, estudios, ciudad y cumpleaños con «Editar perfil».</p>'}</div></div>` : ""}
      ${d.friends.length ? `<div class="card"><h3>Amigos · ${d.friendCount}</h3>
        <div class="grid3">${d.friends.slice(0, 6).map(f => `<div class="cell" onclick="openProfile(${f.id})">
          ${f.profileVideoMediaId ? `<video ${ndv()} class="grid-video" src="/media/${f.profileVideoMediaId}" ${f.photoMediaId ? `poster="/media/${f.photoMediaId}"` : ""} autoplay muted loop ontimeupdate="if(this.currentTime>=99){this.currentTime=0;this.play().catch(()=>{})}" playsinline preload="metadata"></video>` : f.photoMediaId ? `<img ${nd()} src="/media/${f.photoMediaId}" alt="">` : `<div class="initial">${esc((f.name || "?")[0].toUpperCase())}</div>`}
          <div class="cap">${esc(f.name)}</div></div>`).join("")}</div></div>` : ""}
      <h2>Publicaciones</h2>
      ${d.posts.map(postCard).join("") || '<div class="card center muted">Todavía no hay publicaciones.</div>'}`,
    photos: `<div class="card"><h3>Fotos</h3>
      ${d.photos.length ? `<div class="grid3">${d.photos.map(ph =>
        `<div class="cell"><img ${nd()} src="/media/${ph.mediaId}" alt=""></div>`).join("")}</div>`
        : '<p class="muted">Todavía no hay fotos. Sube tu foto de perfil, tu portada o publica una foto.</p>'}</div>`,
    friends: `<div class="card"><h3>Amigos · ${d.friendCount}</h3>
      ${d.friends.length ? `<div class="grid3">${d.friends.map(f => `<div class="cell" onclick="openProfile(${f.id})">
        ${f.profileVideoMediaId ? `<video ${ndv()} class="grid-video" src="/media/${f.profileVideoMediaId}" ${f.photoMediaId ? `poster="/media/${f.photoMediaId}"` : ""} autoplay muted loop ontimeupdate="if(this.currentTime>=99){this.currentTime=0;this.play().catch(()=>{})}" playsinline preload="metadata"></video>` : f.photoMediaId ? `<img ${nd()} src="/media/${f.photoMediaId}" alt="">` : `<div class="initial">${esc((f.name || "?")[0].toUpperCase())}</div>`}
        <div class="cap">${esc(f.name)}</div></div>`).join("")}</div>`
        : '<p class="muted">Todavía no hay amigos aquí. Busca gente en la pestaña Gente.</p>'}</div>`,
    info: `<div class="card"><h3>Información</h3>
      <div class="info-list">
        <div><span class="ico">👤</span><span>${esc(u.name)} ${u.premium ? '<span class="badge">PREMIUM</span>' : ""}</span></div>
        ${u.bio ? `<div><span class="ico">💬</span><span>${esc(u.bio)}</span></div>` : ""}
        ${info.map(([ico, txt]) => `<div><span class="ico">${ico}</span><span>${txt}</span></div>`).join("")}
      </div>
      ${isMe ? '<button style="width:100%;margin-top:10px" onclick="editProfileView()">✏️ Editar perfil</button>' : ""}
      </div>`,
  }[profileTab] || "";
  const prem = isMe ? await api("/api/premium").catch(() => ({})) : {};
  shell(`
    <div class="profile-head">
      <div class="cover">${u.coverVideoMediaId
          ? `<video ${ndv()} class="cover-video" style="${coverStyle(u)}" src="/media/${u.coverVideoMediaId}" ${u.coverMediaId ? `poster="/media/${u.coverMediaId}"` : ""} autoplay muted loop ontimeupdate="if(this.currentTime>=99){this.currentTime=0;this.play().catch(()=>{})}" playsinline preload="metadata" aria-label="Portada en movimiento"></video>`
          : u.coverMediaId ? `<img ${nd()} style="${coverStyle(u)}" src="/media/${u.coverMediaId}" alt="">` : ""}
        ${isMe ? `<button class="edit-cover" onclick="document.getElementById('coverFile').click()">📷 Foto de portada</button>
        <button class="edit-cover edit-cover-video" onclick="document.getElementById('coverVideoFile').click()">🎬 Video de portada</button>
        ${(me.coverVideoMediaId || me.coverMediaId) ? `<button class="edit-cover edit-cover-adjust" onclick="openCoverEditor()">🎯 Ajustar portada</button>` : ""}
        <input id="coverFile" type="file" accept="image/*" style="display:none" onchange="saveCover(this)">
        <input id="coverVideoFile" type="file" accept="video/*" style="display:none" onchange="saveCoverVideoOnly(this)">` : ""}
      </div>
      <div class="profile-main">
        <div class="profile-photo${profileHasStory ? " has-story" : ""}"${profileHasStory ? ` title="Ver historia" onclick="openStoryByAuthor(event,${u.id})"` : ""}>${u.profileVideoMediaId ? `<video ${ndv()} src="/media/${u.profileVideoMediaId}" ${u.photoMediaId ? `poster="/media/${u.photoMediaId}"` : ""} autoplay muted loop ontimeupdate="if(this.currentTime>=99){this.currentTime=0;this.play().catch(()=>{})}" playsinline preload="metadata"></video>` : u.photoMediaId ? `<img ${nd()} src="/media/${u.photoMediaId}" alt="">` : esc((u.name || "?")[0].toUpperCase())}</div>
        ${profileHasStory ? `<p class="muted center" style="margin:6px 0 0">Toca la foto para ver su historia</p>` : ""}
        <div class="profile-name">${esc(u.name)} ${u.premium ? '<span class="badge">PREMIUM</span>' : ""}</div>
        ${u.bio ? `<div class="profile-bio">${esc(u.bio)}</div>` : ""}
        <div class="muted" style="margin-top:4px">${d.friendCount} amigo${d.friendCount === 1 ? "" : "s"}${u.city ? " · 📍 " + esc(u.city) : ""}</div>
        <div class="profile-btns">
          ${isMe ? `<button onclick="editProfileView()">✏️ Editar perfil</button>
                    <button class="ghost" onclick="document.getElementById('photoFile').click()">📷 Foto de perfil</button>
                    <button class="ghost" onclick="document.getElementById('profileVideoFile').click()">🎬 Video de perfil</button>
                    <input id="photoFile" type="file" accept="image/*" style="display:none" onchange="savePhotoOnly(this)">
                    <input id="profileVideoFile" type="file" accept="video/*" style="display:none" onchange="saveProfileVideoOnly(this)">`
            : d.isFriend ? `<button onclick="openChat(${u.id},'${esc(u.name)}')">💬 Mensaje</button>
                    <button onclick="startVideoCall(${u.id},'${esc(u.name)}')">📹 Videollamada</button>
                    <button class="ghost" onclick="blockUser(${u.id})">Bloquear</button>`
            : d.received ? `<button onclick="acceptFriend(${u.id})">✓ Aceptar solicitud</button>
                    <button class="ghost" onclick="blockUser(${u.id})">Bloquear</button>`
            : d.sent ? `<button class="ghost" disabled>Solicitud enviada</button>
                    <button class="ghost" onclick="blockUser(${u.id})">Bloquear</button>`
            : `<button onclick="addFriend(${u.id})">➕ Agregar amigo</button>
               <button onclick="startVideoCall(${u.id},'${esc(u.name)}')">📹 Videollamada</button>
               <button class="ghost" onclick="reportTarget('user',${u.id})">🚩 Reportar</button>`}
        </div>
        <div class="profile-tabs">
          ${[["posts","Publicaciones"],["photos","Fotos"],["friends","Amigos"],["info","Información"]]
            .map(([t, l]) => `<button class="${profileTab === t ? "on" : ""}" onclick="profileTab='${t}';render()">${l}</button>`).join("")}
        </div>
      </div>
    </div>
    ${tabContent}
    ${isMe ? `
    ${installButton()}
    <div class="card"><h2>Premium: $69 al mes los primeros 2 meses, después $119</h2>
    <p class="muted">Contenido de adultos sin límite, insignia, historias destacadas y sin anuncios. ${prem.trial ? "Estás en tu día gratis." : me.premium ? "Ya lo tienes activo." : ""}</p>
    ${prem.clabe ? `<p>Transferencia: <b>$${prem.price || 69}</b> a la CLABE <b>${esc(prem.clabe)}</b>, concepto solo <b>plaza</b>.</p>
      <button class="ghost" onclick="navigator.clipboard.writeText('${esc(prem.clabe)}');alert('CLABE copiada')">Copiar CLABE</button>` : ""}
    ${prem.cardAvailable ? `<button onclick="payCard()">Pagar con tarjeta $${prem.priceCard || 76}</button>` : ""}
    ${prem.stripeLink ? `<p><a href="${esc(prem.stripeLink)}">Pagar con tarjeta</a></p>` : ""}
    <p class="muted">Al detectarse tu pago se activa solo. Al vencer sin pago, se corta de inmediato.</p></div>
    ${me.founder ? `<div class="card"><h2>💎 Mi cuenta de creador</h2>
      <p class="muted">Activa y verificada gratis como fundador. Publica contenido para tus suscriptores, cambia tu precio y ve tus ingresos: recibes el <b>100%</b>, sin comisión.</p>
      <button style="width:100%" onclick="go('creators')">Mi cuenta de creador</button></div>
      <div class="card"><h2>Panel del fundador</h2><div id="admin">Cargando…</div></div>` : ""}
    <p class="center muted">Solo mayores de 18 años · <a href="#" onclick="rulesView();return false">Reglas</a></p>
    <button class="ghost" onclick="logout()">Cerrar sesión</button>` : ""}`);
  if (isMe && me.founder) loadAdmin();
}
// ---------- Encuadre de portada según la toma: arrastrar + zoom ----------
const coverStyle = u => `object-position:${u.coverPosX ?? 50}% ${u.coverPosY ?? 50}%;transform:scale(${u.coverZoom ?? 1});transform-origin:${u.coverPosX ?? 50}% ${u.coverPosY ?? 50}%`;
let coverEdit = null;
window.openCoverEditor = (file = null, kind = null, returnToEdit = false) => {
  const isVideo = kind ? kind === "video" : !!me.coverVideoMediaId;
  const src = file ? URL.createObjectURL(file)
    : isVideo ? `/media/${me.coverVideoMediaId}` : `/media/${me.coverMediaId}`;
  coverEdit = { file, isVideo, returnToEdit,
    x: file ? 50 : (me.coverPosX ?? 50), y: file ? 50 : (me.coverPosY ?? 50),
    zoom: file ? 1 : (me.coverZoom ?? 1) };
  const el = document.createElement("div");
  el.id = "coverEditor"; el.className = "cover-editor";
  el.innerHTML = `<div class="cover-editor-card">
    <h3 style="margin-top:0">🎯 Ajusta tu portada</h3>
    <p class="muted">Arrastra ${isVideo ? "el video" : "la foto"} para encuadrarla según la toma y usa el zoom si quieres acercar.</p>
    <div class="cover-frame" id="coverFrame">${isVideo
      ? `<video ${ndv()} id="coverFrameMedia" src="${src}" autoplay muted loop playsinline ontimeupdate="if(this.currentTime>=99){this.currentTime=0;this.play().catch(()=>{})}"></video>`
      : `<img ${nd()} id="coverFrameMedia" src="${src}" alt="">`}</div>
    <label class="muted">Zoom</label>
    <input id="coverZoom" type="range" min="1" max="3" step="0.01" value="${coverEdit.zoom}" oninput="coverZoomInput(this.value)">
    <div class="row"><button class="ghost grow" onclick="closeCoverEditor()">Cancelar</button>
    <button class="grow" id="coverSaveBtn" onclick="saveCoverEditor()">Guardar portada</button></div></div>`;
  document.body.appendChild(el);
  applyCoverFrame();
  const frame = document.getElementById("coverFrame");
  const pointers = new Map(); let lastDist = 0;
  frame.addEventListener("pointerdown", e => { pointers.set(e.pointerId, e); frame.setPointerCapture(e.pointerId); });
  frame.addEventListener("pointermove", e => {
    if (!pointers.has(e.pointerId)) return;
    const prev = pointers.get(e.pointerId); pointers.set(e.pointerId, e);
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      const dist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
      if (lastDist) { coverEdit.zoom = Math.min(3, Math.max(1, coverEdit.zoom * dist / lastDist));
        document.getElementById("coverZoom").value = coverEdit.zoom; applyCoverFrame(); }
      lastDist = dist; return;
    }
    const r = frame.getBoundingClientRect();
    coverEdit.x = Math.min(100, Math.max(0, coverEdit.x - (e.clientX - prev.clientX) / r.width * 100 / coverEdit.zoom));
    coverEdit.y = Math.min(100, Math.max(0, coverEdit.y - (e.clientY - prev.clientY) / r.height * 100 / coverEdit.zoom));
    applyCoverFrame();
  });
  const end = e => { pointers.delete(e.pointerId); lastDist = 0; };
  frame.addEventListener("pointerup", end); frame.addEventListener("pointercancel", end);
};
function applyCoverFrame() {
  const m = document.getElementById("coverFrameMedia"); if (!m || !coverEdit) return;
  m.style.objectPosition = `${coverEdit.x}% ${coverEdit.y}%`;
  m.style.transform = `scale(${coverEdit.zoom})`;
  m.style.transformOrigin = `${coverEdit.x}% ${coverEdit.y}%`;
}
window.coverZoomInput = v => { if (coverEdit) { coverEdit.zoom = Number(v); applyCoverFrame(); } };
window.closeCoverEditor = () => { document.getElementById("coverEditor")?.remove(); coverEdit = null; };
window.saveCoverEditor = async () => {
  if (!coverEdit) return;
  const btn = document.getElementById("coverSaveBtn");
  const frame = { coverPosX: coverEdit.x, coverPosY: coverEdit.y, coverZoom: coverEdit.zoom };
  try {
    if (btn) { btn.disabled = true; btn.textContent = "Guardando…"; }
    if (coverEdit.file && coverEdit.isVideo) await uploadCoverVideo(coverEdit.file, frame);
    else if (coverEdit.file) await api("/api/me/cover", { method: "POST",
      body: { dataUrl: await fileToDataUrl(coverEdit.file), ...frame } });
    else await api("/api/me/cover-position", { method: "POST", body: frame });
    me = (await api("/api/me")).user;
    const back = coverEdit.returnToEdit; closeCoverEditor();
    alert("✅ Portada guardada con tu encuadre");
    if (back) editProfileView(); else { profileId = me.id; view = "profile"; render(); }
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = "Guardar portada"; }
    alert("No se pudo guardar la portada: " + e.message);
  }
};
window.saveCover = input => {
  const file = input.files[0]; input.value = ""; if (!file) return;
  openCoverEditor(file, "image");
};
async function uploadCoverVideo(file, frame = {}) {
  if (!file.type.startsWith("video/")) throw new Error("Elige un video para tu portada.");
  if (file.size > 50 * 1024 * 1024) throw new Error("El video de portada pasa de 50 MB. Elige uno de menor calidad.");
  const duration = await videoDuration(file);
  if (!Number.isFinite(duration) || duration <= 0) throw new Error("No se pudo leer ese video.");
  return api("/api/me/cover-video", { method: "POST",
    body: { dataUrl: await rawFileToDataUrl(file), durationSeconds: duration, ...frame } });
}
window.saveCoverVideoOnly = input => {
  const file = input.files[0]; input.value = ""; if (!file) return;
  openCoverEditor(file, "video");
};
window.removeCoverVideo = async () => {
  if (!confirm("¿Quitar tu video de portada?")) return;
  try {
    await api("/api/me/cover-video", { method: "DELETE", body: {} });
    me = (await api("/api/me")).user; alert("Video de portada quitado."); render();
  } catch (e) { alert("No se pudo quitar: " + e.message); }
};
window.coverFromEdit = (input, kind) => {
  const file = input.files[0]; input.value = ""; if (!file) return;
  openCoverEditor(file, kind, true);
};
window.previewCoverVideo = async input => {
  const file = input.files[0], box = document.getElementById("pCoverVideoPreview");
  if (!file || !box) return;
  try {
    const duration = await videoDuration(file);
    box.innerHTML = `<video ${ndv()} class="cover-video-preview" src="${URL.createObjectURL(file)}" autoplay muted loop ontimeupdate="if(this.currentTime>=99){this.currentTime=0;this.play().catch(()=>{})}" playsinline></video>
      <p class="muted">Dura ${Math.round(duration)} segundos. Se verá en bucle sin sonido en tu portada${duration > 99 ? ", recortado a 1:39" : ""}. Toca «Guardar cambios».</p>`;
  } catch (e) { box.innerHTML = `<p class="error">${esc(e.message)}</p>`; input.value = ""; }
};
window.savePhotoOnly = async input => {
  const file = input.files[0]; if (!file) return;
  try { await api("/api/me/photo", { method: "POST", body: { dataUrl: await fileToDataUrl(file) } });
    me = (await api("/api/me")).user; alert("✅ Foto de perfil guardada"); render();
  } catch (e) { alert("No se pudo guardar la foto: " + e.message); }
};
const videoDuration = file => new Promise((resolve, reject) => {
  const url = URL.createObjectURL(file), video = document.createElement("video");
  video.preload = "metadata";
  video.onloadedmetadata = () => { const d = video.duration; URL.revokeObjectURL(url); resolve(d); };
  video.onerror = () => { URL.revokeObjectURL(url); reject(new Error("No se pudo leer ese video.")); };
  video.src = url;
});
async function uploadProfileVideo(file) {
  if (!file.type.startsWith("video/")) throw new Error("Elige un video para tu perfil.");
  if (file.size > 50 * 1024 * 1024) throw new Error("El video de perfil pasa de 50 MB. Elige uno de menor calidad.");
  const duration = await videoDuration(file);
  if (!Number.isFinite(duration) || duration <= 0)
    throw new Error("No se pudo leer ese video.");
  return api("/api/me/profile-video", { method: "POST",
    body: { dataUrl: await rawFileToDataUrl(file), durationSeconds: duration } });
}
window.saveProfileVideoOnly = async input => {
  const file = input.files[0]; if (!file) return;
  try {
    await uploadProfileVideo(file);
    me = (await api("/api/me")).user;
    alert("✅ Video de perfil guardado. Se reproduce en bucle sin sonido (máximo 1:39).");
    render();
  } catch (e) { alert("No se pudo guardar el video: " + e.message); }
  finally { input.value = ""; }
};
window.removeProfileVideo = async () => {
  if (!confirm("¿Quitar tu video de perfil?")) return;
  try {
    await api("/api/me/profile-video", { method: "DELETE", body: {} });
    me = (await api("/api/me")).user; alert("Video de perfil quitado."); render();
  } catch (e) { alert("No se pudo quitar: " + e.message); }
};
window.editProfileView = () => {
  shell(`<h2>✏️ Editar perfil</h2>
    <div class="card">
    <label class="muted">Foto de portada (amplia, ajustable según la toma)</label>
    ${me.coverMediaId ? `<img ${nd()} class="post-media" style="width:100%;margin:6px 0;border-radius:10px" src="/media/${me.coverMediaId}" alt="">` : ""}
    <input id="pCover" type="file" accept="image/*" onchange="coverFromEdit(this,'image')">
    <div id="pCoverPreview" class="center"></div>
    <label class="muted">🎬 Video de portada en movimiento (de 1 segundo a 1:39; bucle sin sonido, ajustable según la toma)</label>
    ${me.coverVideoMediaId ? `<video ${ndv()} class="cover-video-preview" src="/media/${me.coverVideoMediaId}" ${me.coverMediaId ? `poster="/media/${me.coverMediaId}"` : ""} autoplay muted loop ontimeupdate="if(this.currentTime>=99){this.currentTime=0;this.play().catch(()=>{})}" playsinline preload="metadata"></video>
    <button class="ghost small" onclick="removeCoverVideo()">Quitar video de portada</button>` : ""}
    <input id="pCoverVideo" type="file" accept="video/*" onchange="coverFromEdit(this,'video')">
    <div id="pCoverVideoPreview" class="center"></div>
    <label class="muted">Foto de perfil</label>
    <input id="pPhoto" type="file" accept="image/*" onchange="previewProfilePhoto(this)">
    <div id="pPhotoPreview" class="center"></div>
    <label class="muted">🎬 Video de perfil en movimiento (de 1 segundo a 1:39; se reproduce en bucle sin sonido)</label>
    ${me.profileVideoMediaId ? `<video ${ndv()} class="profile-video-preview" src="/media/${me.profileVideoMediaId}" ${me.photoMediaId ? `poster="/media/${me.photoMediaId}"` : ""} autoplay muted loop ontimeupdate="if(this.currentTime>=99){this.currentTime=0;this.play().catch(()=>{})}" playsinline preload="metadata"></video>
    <button class="ghost small" onclick="removeProfileVideo()">Quitar video de perfil</button>` : ""}
    <input id="pProfileVideo" type="file" accept="video/*" onchange="previewProfileVideo(this)">
    <div id="pProfileVideoPreview" class="center"></div>
    <label class="muted">Nombre visible</label>
    <input id="pName" value="${esc(me.name)}" placeholder="Tu nombre visible">
    <label class="muted">Bio</label>
    <textarea id="pBio" placeholder="Cuéntanos de ti">${esc(me.bio)}</textarea>
    <label class="muted">Ciudad</label>
    <input id="pCity" value="${esc(me.city)}" placeholder="Tu ciudad">
    <label class="muted">Trabajo</label>
    <input id="pWork" value="${esc(me.work || "")}" placeholder="¿Dónde trabajas?">
    <label class="muted">Estudios</label>
    <input id="pStudies" value="${esc(me.studies || "")}" placeholder="¿Dónde estudiaste?">
    <label class="muted">Estado civil</label>
    <select id="pRelationship"><option value="">Sin decir</option>
      ${RELATIONSHIPS.map(r => `<option ${me.relationship === r ? "selected" : ""}>${r}</option>`).join("")}</select>
    <label class="muted">Cumpleaños (solo día y mes, sin año)</label>
    <div class="row">
      <input id="pBirthDay" type="number" min="1" max="31" placeholder="Día" value="${me.birthdayDay || ""}">
      <select id="pBirthMonth"><option value="">Mes</option>
        ${MONTHS.map((m, i) => `<option value="${i + 1}" ${me.birthdayMonth === i + 1 ? "selected" : ""}>${m}</option>`).join("")}</select>
    </div>
    <button id="saveProfileBtn" style="width:100%" onclick="saveProfile()">Guardar cambios</button>
    <p class="muted center">Tu nombre, fotos y videos se actualizan al instante en el muro, Citas, Swingers y Creadoras.</p>
    <button class="ghost" style="width:100%" onclick="render()">Cancelar</button>
    </div>`);
};
window.previewEditPhoto = (input, boxId) => {
  const file = input.files[0], box = document.getElementById(boxId);
  if (file && box) box.innerHTML = `<img ${nd()} class="post-media" style="width:100%;margin:6px 0;border-radius:10px" src="${URL.createObjectURL(file)}" alt="Vista previa">
    <p class="muted">Así se verá. Toca «Guardar cambios».</p>`;
};
window.previewProfilePhoto = input => {
  const file = input.files[0], box = document.getElementById("pPhotoPreview");
  if (file && box) box.innerHTML = `<img ${nd()} class="post-media" style="width:100%;margin:6px 0;border-radius:10px" src="${URL.createObjectURL(file)}" alt="Tu nueva foto">
    <p class="muted">Así se verá tu foto. Toca «Guardar cambios».</p>`;
};
window.previewProfileVideo = async input => {
  const file = input.files[0], box = document.getElementById("pProfileVideoPreview");
  if (!file || !box) return;
  try {
    const duration = await videoDuration(file);
    if (!Number.isFinite(duration) || duration <= 0) {
      box.innerHTML = `<p class="error">No se pudo leer ese video.</p>`;
      input.value = ""; return;
    }
    box.innerHTML = `<video ${ndv()} class="profile-video-preview" src="${URL.createObjectURL(file)}" autoplay muted loop ontimeupdate="if(this.currentTime>=99){this.currentTime=0;this.play().catch(()=>{})}" playsinline></video>
      <p class="muted">Dura ${Math.round(duration)} segundos. Se verá en bucle sin sonido${duration > 99 ? ", recortado a 1:39" : ""}. Toca «Guardar cambios».</p>`;
  } catch (e) { box.innerHTML = `<p class="error">${esc(e.message)}</p>`; input.value = ""; }
};
window.saveProfile = async () => {
  const btn = document.getElementById("saveProfileBtn");
  const name = document.getElementById("pName").value.trim();
  if (!name) return alert("Escribe tu nombre visible.");
  try {
    if (btn) { btn.disabled = true; btn.textContent = "Guardando…"; }
    const cover = document.getElementById("pCover")?.files[0];
    if (cover) await api("/api/me/cover", { method: "POST", body: { dataUrl: await fileToDataUrl(cover) } });
    const file = document.getElementById("pPhoto").files[0];
    if (file) await api("/api/me/photo", { method: "POST", body: { dataUrl: await fileToDataUrl(file) } });
    const profileVideo = document.getElementById("pProfileVideo")?.files[0];
    if (profileVideo) await uploadProfileVideo(profileVideo);
    await api("/api/me", { method: "POST", body: { name,
      city: document.getElementById("pCity").value, bio: document.getElementById("pBio").value,
      work: document.getElementById("pWork").value, studies: document.getElementById("pStudies").value,
      relationship: document.getElementById("pRelationship").value,
      birthdayDay: document.getElementById("pBirthDay").value || null,
      birthdayMonth: document.getElementById("pBirthMonth").value || null } });
    me = (await api("/api/me")).user;
    alert("✅ Perfil guardado: " + me.name);
    profileId = me.id; profileTab = "posts"; render();
  } catch (e) {
    if (btn) { btn.disabled = false; btn.textContent = "Guardar cambios"; }
    alert("No se pudo guardar: " + e.message);
  }
};
// ---------- Buscador ----------
async function searchView() {
  shell(`<h2>🔍 Buscar</h2><p class="muted">Buscando «${esc(searchTerm)}»…</p>`);
  const d = await api(`/api/search?q=${encodeURIComponent(searchTerm)}`).catch(() => ({ people: [], groups: [] }));
  shell(`<h2>🔍 Resultados para «${esc(searchTerm)}»</h2>
    <h3>Personas</h3>
    ${d.people.map(u => `<div class="card person">
      <div onclick="openProfile(${u.id})" style="cursor:pointer">${avatar(u.name, u.photoMediaId, u.id, u.profileVideoMediaId)}</div>
      <div class="grow"><b onclick="openProfile(${u.id})" style="cursor:pointer">${esc(u.name)}</b>
      ${u.premium ? '<span class="badge">PREMIUM</span>' : ""}
      <div class="muted">${esc(u.city)} ${esc(u.bio)}</div></div></div>`).join("")
      || '<div class="card muted">Nadie con ese nombre o ciudad.</div>'}
    <h3>Grupos</h3>
    ${d.groups.map(g => `<div class="card"><b>${esc(g.name)}</b>
      <div class="muted">${esc(g.description)} · ${g.members} miembros</div>
      <div class="actions">${g.joined
        ? `<button class="small" onclick="groupOpen=${g.id};render()">Ver publicaciones</button>`
        : `<button class="small" onclick="joinGroup(${g.id})">Unirme</button>`}</div></div>`).join("")
      || '<div class="card muted">Sin grupos con ese nombre.</div>'}`);
}
window.payCard = async () => { const d = await api("/api/premium/checkout", { method: "POST", body: {} }); location.href = d.url; };
window.logout = async () => { await api("/api/auth/logout", { method: "POST", body: {} }).catch(() => {}); try { localStorage.removeItem("plaza_token"); } catch {} me = null; render(); };
async function loadAdmin() {
  const d = await api("/api/admin/overview");
  document.getElementById("admin").innerHTML =
    `<div class="card"><h3>📣 Mensaje a todos</h3>
     <p class="muted">Les llega a todos los usuarios registrados como aviso y mensaje. No podrán responderte salvo que los aceptes como amigos o les escribas tú directamente.</p>
     <textarea id="broadcastBody" rows="3" maxlength="2000" placeholder="Escribe tu mensaje para todos" style="width:100%"></textarea>
     <button style="width:100%" onclick="sendBroadcast()">📣 Enviar a todos</button>
     <div id="broadcastResult" class="muted"></div></div>
     <p>Usuarios: <b>${d.users}</b> · Premium: <b>${d.premium}</b></p>
     <h3>Reportes abiertos (${d.reports.length})</h3>` +
    (d.reports.map(r => `<div class="card">${esc(r.target_type)} #${r.target_id} — ${esc(r.reason)}
      <div class="muted">Reportó ${esc(r.reporter_name)}</div>
      <div class="actions">
      <button class="ghost small" onclick="resolveReport(${r.id},'dismiss')">Descartar</button>
      <button class="ghost small" onclick="resolveReport(${r.id},'hide')">Ocultar contenido</button>
      <button class="small" onclick="resolveReport(${r.id},'suspend')">Suspender cuenta</button></div></div>`).join("")
      || '<p class="muted">Sin reportes.</p>') +
    `<h3>Creadoras: cobrado $${d.creatorTotals?.gross||0} · tu 21% $${d.creatorTotals?.commission||0} · para ellas $${d.creatorTotals?.net||0}</h3>
     <h4>Verificaciones pendientes (${(d.pendingVerifications||[]).length})</h4>` +
    ((d.pendingVerifications||[]).map(c => `<div class="card"><b>${esc(c.name)}</b> ${esc(c.email)} · $${c.price_mxn}/mes
      <div class="row"><img ${nd()} class="post-media" src="/media/${c.id_media_id}" alt="identificación">
      <img ${nd()} class="post-media" src="/media/${c.selfie_media_id}" alt="selfie"></div>
      <div class="actions"><button class="small" onclick="verifyCreator(${c.user_id},true)">Aprobar ✓</button>
      <button class="ghost small" onclick="verifyCreator(${c.user_id},false)">Rechazar</button></div></div>`).join("")
      || '<p class="muted">Sin verificaciones pendientes.</p>') +
    `<h4>Pagos a creadoras por hacer (${(d.payoutRequests||[]).length})</h4>` +
    ((d.payoutRequests||[]).map(r => `<div class="card"><b>${esc(r.name)}</b>: págale <b>$${r.amount_mxn}</b> a su CLABE ${esc(r.clabe)}
      <div class="actions"><button class="small" onclick="markPayoutPaid(${r.id})">Ya le pagué</button></div></div>`).join("")
      || '<p class="muted">Nada por pagar.</p>') +
    `<h4>Saldos por creadora</h4>` + (d.creatorBalances||[]).map(c =>
      `<p class="muted">${esc(c.name)} (${esc(c.status)}): ganado $${c.earned} · pagado $${c.paid} · por cobrar $${c.available}</p>`).join("") +
    `<h3>Pagos recientes</h3>` + d.payments.map(p =>
      `<p class="muted">$${p.amount_mxn} · ${esc(p.method)} · ${esc(p.email)} · ${new Date(p.created_at).toLocaleString("es-MX")}</p>`).join("");
}
window.resolveReport = async (id, action) => { await api(`/api/admin/reports/${id}/resolve`, { method: "POST", body: { action } }); render(); };
window.sendBroadcast = async () => {
  const body = document.getElementById("broadcastBody").value.trim();
  if (!body) return alert("Escribe el mensaje para todos.");
  if (!confirm("¿Enviar este mensaje a TODOS los usuarios registrados?")) return;
  try { const d = await api("/api/admin/broadcast", { method: "POST", body: { body } });
    document.getElementById("broadcastBody").value = "";
    document.getElementById("broadcastResult").textContent = `✅ ${d.message}`;
    alert(`✅ ${d.message}`);
  } catch (e) { alert(e.message); }
};

render();

// ---------- Creadoras (79% para ella, 21% La Plaza) ----------
async function creatorsView() {
  const [d, mine] = await Promise.all([api("/api/creators"), api("/api/creators/me").catch(() => ({ creator: null }))]);
  shell(`<h2>🔞 Creadoras</h2>
    <p class="muted">Suscríbete a tu creadora favorita. Ella recibe el <b>79%</b> de cada pago; La Plaza se queda 21%. Vista previa de 1 segundo gratis, una sola vez.</p>
    ${d.creators.map(c => `<div class="card row">${avatar(c.name, c.photoMediaId, c.userId, c.profileVideoMediaId)}
      <div class="grow"><b>${esc(c.name)}</b> <span class="badge">${c.founder ? "FUNDADOR ✓" : "CREADORA ✓"}</span>
      <div class="muted">${esc(c.city)} · ${c.subscribers} suscriptores</div><div>${esc(c.bio)}</div></div>
      ${c.userId === me.id ? '<span class="muted">Eres tú</span>'
        : c.subscribed ? '<span class="badge">SUSCRITO</span>'
        : `<button class="small" onclick="subscribeCreator(${c.userId},'c${c.userId}')">Suscribirme $${c.price}/mes</button>`}
      <div id="paybox-c${c.userId}"></div></div>`).join("")
      || '<div class="card muted">Todavía no hay creadoras verificadas. Sé la primera.</div>'}
    <div id="creatorPanel">${mine.creator ? creatorPanelHtml(mine) : creatorApplyHtml()}</div>`);
}
function creatorApplyHtml() {
  return `<div class="card"><h2>💎 Quiero ser creadora</h2>
    <p class="muted">Gana con tus suscriptores: recibes el <b>79%</b> de cada pago, directo a tu CLABE. Solo mayores de 18: verifica tu edad con identificación y selfie (solo las ve el fundador, nunca son públicas).</p>
    <label class="muted">Fecha de nacimiento</label><input id="crBirth" type="date">
    <input id="crPrice" type="number" min="89" value="149" placeholder="Precio mensual (mínimo $89)">
    <input id="crBio" placeholder="Tu bio de creadora">
    <input id="crClabe" inputmode="numeric" maxlength="18" placeholder="Tu CLABE (18 dígitos) para pagarte">
    <label class="muted">Foto de tu identificación</label><input id="crId" type="file" accept="image/*">
    <label class="muted">Selfie</label><input id="crSelfie" type="file" accept="image/*">
    <button style="width:100%" onclick="applyCreator()">Verificarme y ser creadora</button></div>`;
}
function creatorPanelHtml(mine) {
  const c = mine.creator, b = mine.balance;
  return `<div class="card"><h2>💎 ${c.founder ? "Mi cuenta de creador" : "Mi panel de creadora"}</h2>
    <p>Estado: <b>${c.founder ? "Activa y verificada ✓ gratis como fundador, sin comisión: recibes el 100%" : c.verified ? "Verificada ✓ ya puedes publicar para suscriptores" : "En revisión: el fundador está verificando tu edad"}</b></p>
    <p>Suscriptores activos: <b>${mine.subscribers.length}</b> · Ganado (${c.founder ? "tu 100%" : "tu 79%"}): <b>$${b.earned}</b>${c.founder ? "" : ` ·
    Pagado: $${b.paid} · En espera: $${b.pending} · <b>Saldo por cobrar: $${b.available}</b>`}</p>
    <input id="crPrice2" type="number" min="89" value="${c.price}" placeholder="Precio mensual">
    <input id="crBio2" value="${esc(c.bio)}" placeholder="Bio">
    ${c.founder ? "" : `<input id="crClabe2" inputmode="numeric" maxlength="18" value="${esc(c.clabe || "")}" placeholder="Tu CLABE (18 dígitos)">`}
    <div class="row"><button class="grow" onclick="saveCreator()">Guardar precio</button>
    ${c.founder ? `<button class="grow" onclick="go('feed')">Publicar contenido</button>` : `<button class="grow" onclick="requestPayout()">Pedir mi pago $${b.available}</button>`}</div>
    <p class="muted">Publica desde el Muro marcando «Solo para mis suscriptores».</p>
    <h3>Mensaje pagado 🔞</h3>
    <input id="ppvTo" type="number" placeholder="ID del suscriptor">
    <input id="ppvPrice" type="number" min="20" value="99" placeholder="Precio">
    <input id="ppvFile" type="file" accept="image/*,video/*">
    <button class="ghost" onclick="sendPpv()">Mandar mensaje pagado</button>
    <h3>Pagos recientes</h3>
    ${mine.payments.map(p => `<p class="muted">$${p.gross_mxn} · tu parte $${p.net_mxn} · ${esc(p.kind)} · ${new Date(p.created_at).toLocaleString("es-MX")}</p>`).join("") || '<p class="muted">Sin pagos todavía.</p>'}
    </div>`;
}
window.applyCreator = async () => {
  try { const idF = document.getElementById("crId").files[0], seF = document.getElementById("crSelfie").files[0];
    const d = await api("/api/creators/apply", { method: "POST", body: {
      birthDate: document.getElementById("crBirth").value, price: Number(document.getElementById("crPrice").value),
      bio: document.getElementById("crBio").value, clabe: document.getElementById("crClabe").value,
      idDataUrl: idF ? await fileToDataUrl(idF) : null, selfieDataUrl: seF ? await fileToDataUrl(seF) : null } });
    alert(d.message); render();
  } catch (e) { alert(e.message); }
};
window.saveCreator = async () => { try { await api("/api/creators/me", { method: "POST", body: {
  price: Number(document.getElementById("crPrice2").value), bio: document.getElementById("crBio2").value,
  clabe: document.getElementById("crClabe2")?.value || "" } }); alert("Guardado."); render(); } catch (e) { alert(e.message); } };
window.requestPayout = async () => { try { const d = await api("/api/creators/me/payout", { method: "POST",
  body: { clabe: document.getElementById("crClabe2")?.value || "" } }); alert(d.message); render(); } catch (e) { alert(e.message); } };
window.sendPpv = async () => { try { const f = document.getElementById("ppvFile").files[0];
  await api("/api/creators/me/ppv", { method: "POST", body: { recipientId: Number(document.getElementById("ppvTo").value),
    price: Number(document.getElementById("ppvPrice").value), dataUrl: f ? await fileToDataUrl(f) : null } });
  alert("Mensaje pagado enviado."); } catch (e) { alert(e.message); } };
window.subscribeCreator = async (creatorId, boxId) => {
  try { const d = await api(`/api/creators/${creatorId}/subscribe`, { method: "POST", body: {} });
    if (d.own) return alert("Eres tú.");
    const box = document.getElementById("paybox-" + boxId);
    if (box) box.innerHTML = `<p>Transfiere <b>$${d.amount}</b> a la CLABE <b>${esc(d.clabe)}</b>,
      concepto exacto <b>${esc(d.concept)}</b>.</p>
      <button class="ghost small" onclick="navigator.clipboard.writeText('${esc(d.clabe)}');alert('CLABE copiada')">Copiar CLABE</button>
      <button class="ghost small" onclick="navigator.clipboard.writeText('${esc(d.concept)}');alert('Concepto copiado')">Copiar concepto</button>
      <p class="muted">${esc(d.message)}</p>`;
    else alert(d.message);
  } catch (e) { alert(e.message); }
};
window.unlockMsg = async id => {
  try { const d = await api(`/api/messages/${id}/unlock`, { method: "POST", body: {} });
    document.getElementById("unlock-" + id).innerHTML =
      `<p>Transfiere <b>$${d.amount}</b> a la CLABE <b>${esc(d.clabe)}</b>, concepto exacto <b>${esc(d.concept)}</b>.</p>
       <button class="ghost small" onclick="navigator.clipboard.writeText('${esc(d.clabe)}');alert('CLABE copiada')">Copiar CLABE</button>
       <button class="ghost small" onclick="navigator.clipboard.writeText('${esc(d.concept)}');alert('Concepto copiado')">Copiar concepto</button>
       <p class="muted">${esc(d.message)}</p>`;
  } catch (e) { alert(e.message); }
};

window.verifyCreator = async (id, approve) => { await api(`/api/admin/creators/${id}/verify`, { method: "POST", body: { approve } }); render(); };
window.markPayoutPaid = async id => { if (confirm("¿Ya le depositaste a su CLABE?")) { await api(`/api/admin/payouts/${id}/paid`, { method: "POST", body: {} }); render(); } };

// ---------- Citas: todo el mundo, México al frente, GPS ----------
const MX_STATES = ["Quintana Roo","Yucatán","Campeche","Ciudad de México","Estado de México","Jalisco","Nuevo León","Puebla","Veracruz","Guanajuato","Querétaro","Chihuahua","Baja California","Sonora","Sinaloa","Coahuila","Tamaulipas","Michoacán","Oaxaca","Chiapas","Guerrero","Hidalgo","Morelos","Tlaxcala","Aguascalientes","Baja California Sur","Colima","Durango","Nayarit","San Luis Potosí","Tabasco","Zacatecas"];
const COUNTRIES = ["México","Estados Unidos","Colombia","Argentina","España","Chile","Perú","Venezuela","Ecuador","Guatemala","Cuba","República Dominicana","Bolivia","Honduras","Paraguay","El Salvador","Nicaragua","Costa Rica","Panamá","Uruguay","Puerto Rico","Brasil","Canadá","Otro país"];
let datingChat = null, gpsCoords = null;
async function datingView() {
  if (datingChat) return datingChatView();
  const meD = await api("/api/dating/me");
  if (!meD.profile) return datingProfileForm(null);
  const [disc, likes, matches] = await Promise.all([
    api("/api/dating/discover"), api("/api/dating/likes"), api("/api/dating/matches")]);
  shell(`<h2>💘 Citas</h2>
    <p class="muted">Gente cercana primero, con tu GPS. México al frente y abierto para todo el mundo. Solo 18+.
    ${disc.premium ? "Premium: sin límite, ves quién te dio like, Boost, pasaporte e incógnito."
      : `Gratis: te quedan ${disc.swipesLeft} perfiles hoy y 1 Super Like. Premium $69 los primeros 2 meses, después $119 desbloquea todo.`}</p>
    <div class="row"><button class="ghost small" onclick="datingProfileForm(${JSON.stringify(meD.raw).replace(/"/g,"&quot;")})">Mi perfil de citas</button>
    <button class="ghost small" onclick="useGps()">📍 Usar mi GPS</button>
    <button class="ghost small" onclick="datingBoost()">🚀 Boost</button>
    <button class="ghost small" onclick="datingRewind()">↩ Retroceder</button></div>
    <div class="card"><h3>Quién te dio like (${likes.count})</h3>
    ${likes.likes.map(l => l.blurred ? `<p class="muted">🔒 ${esc(l.label)}</p>`
      : `<div class="row">${avatar(l.name, l.photoMediaId)}<div class="grow"><b>${esc(l.name)}, ${l.age}</b>
         <div class="muted">${esc(l.city)}, ${esc(l.country)}${l.super ? " · ⭐ Super Like" : ""}</div></div>
         <button class="small" onclick="datingSwipe(${l.userId},'like')">❤️ Match</button></div>`).join("")
      || '<p class="muted">Todavía nadie. Desliza y haz match.</p>'}
    ${likes.premium ? "" : '<button class="small" onclick="go(\'profile\')">Premium $69 los primeros 2 meses, después $119: ver quién</button>'}</div>
    <div class="card"><h3>Pasaporte e incógnito ${disc.premium ? "" : "(Premium)"}</h3>
      <select id="passCountry">${COUNTRIES.map(c => `<option>${c}</option>`).join("")}</select>
      <input id="passCity" placeholder="Ciudad (ej. Cancún, Playa del Carmen, Tulum, CDMX)">
      <label class="check"><input type="checkbox" id="incognito"><span>Incógnito: solo me ve quien ya me dio like</span></label>
      <button class="ghost small" onclick="datingSettings()">Guardar</button></div>
    <h3>Descubrir</h3>
    ${disc.profiles.map(datingCard).join("") || '<div class="card muted">No hay perfiles nuevos cerca. Prueba el pasaporte o invita gente.</div>'}
    <h3>Tus matches (${matches.matches.length})</h3>
    ${matches.matches.map(m => `<div class="card row">${avatar(m.name, m.photoMediaId)}
      <div class="grow"><b>${esc(m.name)}, ${m.age}</b><div class="muted">${esc(m.city)}, ${esc(m.country)}</div></div>
      <button class="small" onclick="openDatingChat(${m.userId},'${esc(m.name)}')">Chat</button></div>`).join("")
      || '<div class="card muted">Sin matches todavía.</div>'}`);
}
function datingCard(p) {
  const photo = p.covered
    ? (p.previewUsed ? `<div class="covered">🔞 Foto de adultos<br><b>Premium $69 los primeros 2 meses, después $119 para seguir viendo</b><br>
        <button class="small" onclick="go('profile')">Pagar Premium</button></div>`
      : `<div class="covered">🔞 Foto de adultos<br>
        <button class="small" data-media="${p.previewMediaId}" onclick="datingPreview(this,${p.userId})">Vista previa de 1 segundo</button>
        <div class="muted">Una sola vez. Después, Premium $69 los primeros 2 meses, después $119.</div></div>`)
    : p.photoMediaId ? `<img ${nd()} class="post-media" src="/media/${p.photoMediaId}" alt="">` : "";
  return `<article class="card">${photo}
    <h3>${esc(p.name)}, ${p.age} ${p.boosted ? "🚀" : ""}</h3>
    <div class="muted">📍 ${esc(p.city)}${p.state ? ", " + esc(p.state) : ""}, ${esc(p.country)}${p.distanceKm != null ? ` · a ${p.distanceKm} km` : ""}</div>
    <p>${esc(p.bio)}</p><div class="muted">${esc(p.interests)}</div>
    <div class="actions">
      <button class="ghost" onclick="datingSwipe(${p.userId},'pass')">✖ Pasar</button>
      <button onclick="datingSwipe(${p.userId},'like')">❤️ Me gusta</button>
      <button class="ghost" onclick="datingSwipe(${p.userId},'super')">⭐ Super Like</button>
      <button class="ghost small" onclick="reportTarget('user',${p.userId})">🚩</button>
      <button class="ghost small" onclick="blockUser(${p.userId})">Bloquear</button>
    </div></article>`;
}
window.datingPreview = async (btn, userId) => {
  // La previa se pide por media; el servidor guarda el uso único.
  const card = btn.closest("article");
  try {
    const mediaId = btn.dataset.media;
    if (!mediaId) { alert("Actualiza la página para ver la previa."); return; }
    const d = await api(`/api/dating/preview/${mediaId}`, { method: "POST", body: {} });
    card.querySelector(".covered").outerHTML = `<img ${nd()} class="post-media" src="/media/${d.mediaId}" alt="">`;
    if (!d.unlimited) setTimeout(() => render(), 1000);
  } catch (e) { alert(e.message); render(); }
};
function datingProfileForm(raw) {
  const r = raw || {};
  shell(`<h2>💘 Tu perfil de citas</h2>
    <p class="muted">Solo mayores de 18. Tu ubicación por GPS se redondea a ~1 km, nunca exacta. México al frente; si eres de otro país, elígelo abajo.</p>
    <div class="card">
    <input id="dName" placeholder="Tu nombre" value="${esc(r.display_name || me.name)}">
    <select id="dGender"><option value="">Soy…</option>${["mujer","hombre","otro"].map(g => `<option ${r.gender===g?"selected":""}>${g}</option>`).join("")}</select>
    <select id="dLooking"><option value="todos">Busco: todos</option>${["mujer","hombre","otro"].map(g => `<option value="${g}" ${r.looking_for===g?"selected":""}>Busco: ${g}</option>`).join("")}</select>
    <textarea id="dBio" placeholder="Cuéntate en una línea">${esc(r.bio || "")}</textarea>
    <input id="dInterests" placeholder="Intereses: playa, música, gym…" value="${esc(r.interests || "")}">
    <label class="muted">País</label>
    <select id="dCountry">${COUNTRIES.map(c => `<option ${(r.country||"México")===c?"selected":""}>${c}</option>`).join("")}</select>
    <label class="muted">Estado (México)</label>
    <select id="dState"><option value="">Elige tu estado</option>${MX_STATES.map(s => `<option ${r.state===s?"selected":""}>${s}</option>`).join("")}</select>
    <input id="dCity" placeholder="Ciudad: Cancún, Playa del Carmen, Tulum, CDMX…" value="${esc(r.city || me.city || "")}">
    <button class="ghost" onclick="useGps(true)">📍 Usar mi GPS (recomendado)</button>
    <div id="gpsMsg" class="muted">${r.lat ? "GPS guardado (redondeado ~1 km)." : "Sin GPS: te ubicamos por tu ciudad."}</div>
    <label class="muted">Foto de citas</label><input id="dPhoto" type="file" accept="image/*">
    <label class="check"><input type="checkbox" id="dAdult"><span>🔞 Mi foto es contenido de adultos (tapada: previa de 1 segundo, luego Premium)</span></label>
    <button style="width:100%" onclick="saveDatingProfile()">Guardar y descubrir gente</button></div>`);
}
window.useGps = (inForm) => {
  if (!navigator.geolocation) return alert("Tu teléfono no dio GPS. Elige tu ciudad a mano.");
  navigator.geolocation.getCurrentPosition(async pos => {
    gpsCoords = { lat: Math.round(pos.coords.latitude * 100) / 100, lng: Math.round(pos.coords.longitude * 100) / 100 };
    const msg = document.getElementById("gpsMsg");
    if (msg) msg.textContent = "📍 GPS listo (redondeado ~1 km, nunca exacto).";
    if (!inForm) { await api("/api/dating/me", { method: "POST", body: { ...gpsCoords } }).catch(() => {}); render(); }
  }, () => alert("No diste permiso de GPS. Elige tu ciudad a mano, no pasa nada."),
  { enableHighAccuracy: false, timeout: 8000 });
};
window.saveDatingProfile = async () => {
  try { const f = document.getElementById("dPhoto").files[0];
    await api("/api/dating/me", { method: "POST", body: {
      name: document.getElementById("dName").value, gender: document.getElementById("dGender").value,
      lookingFor: document.getElementById("dLooking").value, bio: document.getElementById("dBio").value,
      interests: document.getElementById("dInterests").value, country: document.getElementById("dCountry").value,
      state: document.getElementById("dState").value, city: document.getElementById("dCity").value,
      photoAdult: document.getElementById("dAdult").checked,
      ...(gpsCoords || {}), dataUrl: f ? await fileToDataUrl(f) : null } });
    render();
  } catch (e) { alert(e.message); }
};
window.datingSwipe = async (id, action) => {
  try { const d = await api("/api/dating/swipe", { method: "POST", body: { targetId: id, action } });
    if (d.match) alert("¡Match! Ya pueden chatear 💘");
    render();
  } catch (e) { alert(e.message); if (e.data?.price) go("profile"); }
};
window.datingBoost = async () => { try { const d = await api("/api/dating/boost", { method: "POST", body: {} }); alert(d.message); render(); } catch (e) { alert(e.message); } };
window.datingRewind = async () => { try { await api("/api/dating/rewind", { method: "POST", body: {} }); render(); } catch (e) { alert(e.message); } };
window.datingSettings = async () => { try { await api("/api/dating/settings", { method: "POST", body: {
  passportCountry: document.getElementById("passCountry").value, passportCity: document.getElementById("passCity").value,
  incognito: document.getElementById("incognito").checked } }); alert("Guardado."); render(); } catch (e) { alert(e.message); } };
window.openDatingChat = (id, name) => { datingChat = { id, name }; view = "dating"; render(); };
async function datingChatView() {
  const d = await api(`/api/dating/chat/${datingChat.id}`);
  shell(`<h2>💘 ${esc(datingChat.name)}</h2>
    <button class="ghost small" onclick="datingChat=null;render()">← Volver a Citas</button>` +
    d.messages.map(m => `<div class="msg ${m.mine ? "mine" : ""}">${esc(m.body)}
      ${m.covered ? (m.previewUsed
        ? `<div class="covered">🔞 Contenido de adultos<br><b>Premium $69 los primeros 2 meses, después $119 para seguir viendo</b></div>`
        : `<div class="covered">🔞 Contenido de adultos<br>
           <button class="small" data-media="${m.previewMediaId}" onclick="datingMsgPreview(this)">Vista previa de 1 segundo</button></div>`)
        : m.mediaId ? (String(m.mediaMime).startsWith("video")
          ? `<video ${ndv()} class="post-media" src="/media/${m.mediaId}" controls playsinline></video>`
          : `<img ${nd()} class="post-media" src="/media/${m.mediaId}" alt="">`) : ""}</div>`).join("") +
    `<div class="card"><input id="dMsg" placeholder="Escribe un mensaje">
     <input id="dMsgFile" type="file" accept="image/*,video/*">
     <label class="check"><input type="checkbox" id="dMsgAdult"><span>🔞 Foto de adultos</span></label>
     <button onclick="sendDatingMsg()">Enviar</button></div>`);
}
window.datingMsgPreview = async btn => {
  try { const d = await api(`/api/dating/preview/${btn.dataset.media}`, { method: "POST", body: {} });
    btn.closest(".covered").outerHTML = `<img ${nd()} class="post-media" src="/media/${d.mediaId}" alt="">`;
    if (!d.unlimited) setTimeout(() => render(), 1000);
  } catch (e) { alert(e.message); render(); }
};
window.sendDatingMsg = async () => { try { const f = document.getElementById("dMsgFile").files[0];
  await api(`/api/dating/chat/${datingChat.id}`, { method: "POST", body: {
    body: document.getElementById("dMsg").value, adult: document.getElementById("dMsgAdult").checked,
    dataUrl: f ? await fileToDataUrl(f) : null } }); render(); } catch (e) { alert(e.message); } };

// ---------- Swingers: parejas, unicornios, chicos y cornudos ----------
const SWING_TYPES = [["pareja","👫 Pareja"],["unicornio","🦄 Chica unicornio"],["chico","🧔 Chico"],["cornudo","🐂 Cornudo"]];
const SWING_SEEKING = ["Intercambio completo","Intercambio suave","Trío MHM","Trío HMH","Ver / que nos vean","Mismo cuarto","Cuarto separado","Amistad primero","Fiestas / clubs","Solo platicar"];
let swingChat = null, swingTypeFilter = "todos";
async function swingView() {
  if (swingChat) return swingChatView();
  const meS = await api("/api/swing/me");
  if (!meS.profile) return swingProfileForm(null);
  const [disc, likes, matches] = await Promise.all([
    api(`/api/swing/discover?type=${swingTypeFilter}`), api("/api/swing/likes"), api("/api/swing/matches")]);
  shell(`<h2>🔥 Swingers</h2>
    <p class="muted">Parejas, chicas unicornio, chicos y cornudos conociéndose entre adultos, sin vergüenza y con respeto.
    Regla de oro: <b>todo con consentimiento de todas las partes</b>; un «no» es no. Es conocer gente, no contratar: nada de servicios pagados.
    Solo 18+. Gente cercana primero con tu GPS; México al frente, abierto al mundo.
    ${disc.premium ? "Premium: chat completo con fotos, ves quién te dio like, filtros completos y Boost."
      : `Gratis: te quedan ${disc.likesLeft} me gusta hoy. Premium $69 los primeros 2 meses, después $119: sin límite, chat completo, quién te dio like, filtros y Boost.`}</p>
    <div class="row"><button class="ghost small" onclick="swingProfileForm(${JSON.stringify(meS.raw).replace(/"/g,"&quot;")})">Mi perfil swinger</button>
    <button class="ghost small" onclick="swingBoost()">🚀 Boost</button></div>
    <div class="row">${[["todos","Todos"],...SWING_TYPES].map(([t,l]) =>
      `<button class="${swingTypeFilter===t?"":"ghost"} small" onclick="swingTypeFilter='${t}';render()">${l}</button>`).join("")}</div>
    <div class="card"><h3>Quién te dio like (${likes.count})</h3>
    ${likes.likes.map(l => l.blurred ? `<p class="muted">🔒 ${esc(l.label)}</p>`
      : `<div class="row">${avatar(l.name, l.photoMediaId)}<div class="grow"><b>${esc(l.name)}, ${l.age}</b> · ${esc(l.typeLabel)}
         <div class="muted">${esc(l.city)}, ${esc(l.country)}</div></div>
         <button class="small" onclick="swingSwipe(${l.userId},'like')">❤️ Match</button></div>`).join("")
      || '<p class="muted">Todavía nadie. Desliza y haz match.</p>'}
    ${likes.premium ? "" : '<button class="small" onclick="go(\'profile\')">Premium $69 los primeros 2 meses, después $119: ver quién</button>'}</div>
    <h3>Descubrir</h3>
    ${disc.profiles.map(swingCard).join("") || '<div class="card muted">No hay perfiles nuevos con ese filtro. Invita gente o cambia el tipo.</div>'}
    <h3>Tus matches (${matches.matches.length})</h3>
    ${matches.matches.map(m => `<div class="card row">${avatar(m.name, m.photoMediaId)}
      <div class="grow"><b>${esc(m.name)}, ${m.age}</b> · ${esc(m.typeLabel)}
      <div class="muted">${esc(m.city)}, ${esc(m.country)}</div></div>
      <button class="small" onclick="openSwingChat(${m.userId},'${esc(m.name)}')">Chat</button></div>`).join("")
      || '<div class="card muted">Sin matches todavía.</div>'}`);
}
function swingCard(p) {
  const photo = p.covered
    ? (p.previewUsed ? `<div class="covered">🔞 Foto de adultos<br><b>Premium $69 los primeros 2 meses, después $119 para seguir viendo</b><br>
        <button class="small" onclick="go('profile')">Pagar Premium</button></div>`
      : `<div class="covered">🔞 Foto de adultos<br>
        <button class="small" data-media="${p.previewMediaId}" onclick="swingPreview(this)">Vista previa de 1 segundo</button>
        <div class="muted">Una sola vez. Después, Premium $69 los primeros 2 meses, después $119.</div></div>`)
    : p.photoMediaId ? `<img ${nd()} class="post-media" src="/media/${p.photoMediaId}" alt="">` : "";
  const partner = p.partnerName ? ` con ${esc(p.partnerName)}${p.partnerAge ? ", " + p.partnerAge : ""}` : "";
  return `<article class="card">${photo}
    <h3>${esc(p.name)}, ${p.age}${partner} ${p.boosted ? "🚀" : ""}</h3>
    <div><span class="badge">${esc(p.typeLabel)}</span></div>
    <div class="muted">📍 ${esc(p.city)}${p.state ? ", " + esc(p.state) : ""}, ${esc(p.country)}${p.distanceKm != null ? ` · a ${p.distanceKm} km` : ""}</div>
    <p>${esc(p.bio)}</p>
    ${p.seeking.length ? `<p><b>Buscan:</b> ${p.seeking.map(esc).join(" · ")}</p>` : ""}
    ${p.limits ? `<p><b>Límites:</b> ${esc(p.limits)}</p>` : ""}
    ${p.rules ? `<p><b>Sus reglas:</b> ${esc(p.rules)}</p>` : ""}
    <div class="actions">
      <button class="ghost" onclick="swingSwipe(${p.userId},'pass')">✖ Pasar</button>
      <button onclick="swingSwipe(${p.userId},'like')">❤️ Me gusta</button>
      <button class="ghost small" onclick="reportTarget('user',${p.userId})">🚩 Reportar</button>
      <button class="ghost small" onclick="blockUser(${p.userId})">Bloquear</button>
    </div></article>`;
}
window.swingPreview = async btn => {
  try { const d = await api(`/api/dating/preview/${btn.dataset.media}`, { method: "POST", body: {} });
    btn.closest(".covered").outerHTML = `<img ${nd()} class="post-media" src="/media/${d.mediaId}" alt="">`;
    if (!d.unlimited) setTimeout(() => render(), 1000);
  } catch (e) { alert(e.message); render(); }
};
function swingProfileForm(raw) {
  const r = raw || {};
  const seeking = (r.seeking || "").split("|");
  shell(`<h2>🔥 Tu perfil swinger</h2>
    <p class="muted">Solo mayores de 18, también tu pareja. Tu GPS se redondea a ~1 km, nunca exacto.
    México al frente; si eres de otro país, elígelo abajo. Sé claro con qué buscas, tus límites y tus reglas:
    eso evita malos ratos y atrae a la gente correcta.</p>
    <div class="card">
    <label class="muted">¿Qué eres?</label>
    <select id="sType">${SWING_TYPES.map(([t,l]) => `<option value="${t}" ${r.profile_type===t?"selected":""}>${l}</option>`).join("")}</select>
    <input id="sName" placeholder="Tu nombre o apodo" value="${esc(r.display_name || me.name)}">
    <input id="sPartner" placeholder="Nombre de tu pareja (parejas y cornudos)" value="${esc(r.partner_name || "")}">
    <input id="sPartnerAge" type="number" min="18" placeholder="Edad de tu pareja" value="${r.partner_age || ""}">
    <textarea id="sBio" placeholder="Cuéntense en una línea: quiénes son, experiencia, ambiente que les gusta">${esc(r.bio || "")}</textarea>
    <label class="muted">¿Qué buscan?</label>
    ${SWING_SEEKING.map(s => `<label class="check"><input type="checkbox" class="sSeeking" value="${esc(s)}" ${seeking.includes(s)?"checked":""}><span>${esc(s)}</span></label>`).join("")}
    <textarea id="sLimits" placeholder="Límites: lo que NO quieren (ej. sin besos, con protección siempre, nada sin avisar)">${esc(r.limits_text || "")}</textarea>
    <textarea id="sRules" placeholder="Sus reglas (ej. primero café en lugar público, todo juntos, ella decide)">${esc(r.rules_text || "")}</textarea>
    <label class="muted">País</label>
    <select id="sCountry">${COUNTRIES.map(c => `<option ${(r.country||"México")===c?"selected":""}>${c}</option>`).join("")}</select>
    <label class="muted">Estado (México)</label>
    <select id="sState"><option value="">Elige tu estado</option>${MX_STATES.map(s => `<option ${r.state===s?"selected":""}>${s}</option>`).join("")}</select>
    <input id="sCity" placeholder="Ciudad: Cancún, Playa del Carmen, Tulum, CDMX…" value="${esc(r.city || me.city || "")}">
    <button class="ghost" onclick="useGps(true)">📍 Usar mi GPS (recomendado)</button>
    <div id="gpsMsg" class="muted">${r.lat ? "GPS guardado (redondeado ~1 km)." : "Sin GPS: te ubicamos por tu ciudad."}</div>
    <label class="muted">Foto</label><input id="sPhoto" type="file" accept="image/*">
    <label class="check"><input type="checkbox" id="sAdult"><span>🔞 Mi foto es contenido de adultos (tapada: previa de 1 segundo, luego Premium)</span></label>
    <label class="check"><input type="checkbox" id="sConsent"><span>Soy mayor de 18 (y mi pareja también) y acepto la regla de oro:
    todo con consentimiento de todas las partes, un «no» es no, y nada de servicios sexuales pagados.</span></label>
    <button style="width:100%" onclick="saveSwingProfile()">Guardar y descubrir gente</button></div>`);
}
window.saveSwingProfile = async () => {
  try { const f = document.getElementById("sPhoto").files[0];
    await api("/api/swing/me", { method: "POST", body: {
      type: document.getElementById("sType").value, name: document.getElementById("sName").value,
      partnerName: document.getElementById("sPartner").value,
      partnerAge: document.getElementById("sPartnerAge").value || null,
      bio: document.getElementById("sBio").value,
      seeking: [...document.querySelectorAll(".sSeeking:checked")].map(x => x.value),
      limits: document.getElementById("sLimits").value, rules: document.getElementById("sRules").value,
      country: document.getElementById("sCountry").value, state: document.getElementById("sState").value,
      city: document.getElementById("sCity").value, photoAdult: document.getElementById("sAdult").checked,
      acceptConsent: document.getElementById("sConsent").checked,
      ...(gpsCoords || {}), dataUrl: f ? await fileToDataUrl(f) : null } });
    render();
  } catch (e) { alert(e.message); }
};
window.swingSwipe = async (id, action) => {
  try { const d = await api("/api/swing/swipe", { method: "POST", body: { targetId: id, action } });
    if (d.match) alert("¡Match! Ya pueden chatear 🔥");
    render();
  } catch (e) { alert(e.message); if (e.data?.price) go("profile"); }
};
window.swingBoost = async () => { try { const d = await api("/api/swing/boost", { method: "POST", body: {} }); alert(d.message); render(); } catch (e) { alert(e.message); } };
window.openSwingChat = (id, name) => { swingChat = { id, name }; view = "swing"; render(); };
async function swingChatView() {
  const d = await api(`/api/swing/chat/${swingChat.id}`);
  shell(`<h2>🔥 ${esc(swingChat.name)}</h2>
    <p class="muted">Chat entre adultos, sin censura. Todo con consentimiento; un «no» es no.
    ${d.premium ? "Premium: chat completo con fotos." : "Gratis: texto sin límite. Premium $69 los primeros 2 meses, después $119: mandar fotos y ver las de adultos sin previa."}</p>
    <button class="ghost small" onclick="swingChat=null;render()">← Volver a Swingers</button>
    <button class="ghost small" onclick="reportTarget('user',${swingChat.id})">🚩 Reportar</button>
    <button class="ghost small" onclick="blockUser(${swingChat.id})">Bloquear</button>` +
    d.messages.map(m => `<div class="msg ${m.mine ? "mine" : ""}">${esc(m.body)}
      ${m.covered ? (m.previewUsed
        ? `<div class="covered">🔞 Contenido de adultos<br><b>Premium $69 los primeros 2 meses, después $119 para seguir viendo</b></div>`
        : `<div class="covered">🔞 Contenido de adultos<br>
           <button class="small" data-media="${m.previewMediaId}" onclick="swingPreview(this)">Vista previa de 1 segundo</button></div>`)
        : m.mediaId ? (String(m.mediaMime).startsWith("video")
          ? `<video ${ndv()} class="post-media" src="/media/${m.mediaId}" controls playsinline></video>`
          : `<img ${nd()} class="post-media" src="/media/${m.mediaId}" alt="">`) : ""}</div>`).join("") +
    `<div class="card"><input id="sMsg" placeholder="Escribe un mensaje">
     <input id="sMsgFile" type="file" accept="image/*,video/*">
     <label class="check"><input type="checkbox" id="sMsgAdult"><span>🔞 Foto de adultos</span></label>
     <button onclick="sendSwingMsg()">Enviar</button></div>`);
}
window.sendSwingMsg = async () => { try { const f = document.getElementById("sMsgFile").files[0];
  await api(`/api/swing/chat/${swingChat.id}`, { method: "POST", body: {
    body: document.getElementById("sMsg").value, adult: document.getElementById("sMsgAdult").checked,
    dataUrl: f ? await fileToDataUrl(f) : null } }); render();
  } catch (e) { alert(e.message); if (e.data?.price) go("profile"); } };
