const app = document.getElementById("app");
let me = null, view = "feed", scope = "public", chatWith = null, groupOpen = null;
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
async function api(path, opts = {}) {
  const r = await fetch(path, { headers: { "Content-Type": "application/json" }, ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data.error || "Algo falló."), { data });
  return data;
}
const avatar = (name, photo) => `<div class="avatar">${photo ? `<img src="/media/${photo}" alt="">` : esc((name || "?")[0].toUpperCase())}</div>`;
const fileToDataUrl = file => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(file); });
function shell(inner) {
  app.innerHTML = `<div class="top"><div class="logo">La <span>Plaza</span></div>
    <div class="muted">${me ? esc(me.name) + (me.premium ? ' <span class="badge">PREMIUM</span>' : "") : "Solo 18+"}</div></div>
    <div class="wrap">${inner}</div>
    ${me ? `<nav class="nav">${[["feed","🏠 Muro"],["people","👥 Gente"],["groups","🧑‍🤝‍🧑 Grupos"],["messages","💬 Mensajes"],["alerts","🔔 Avisos"],["profile","👤 Perfil"]]
      .map(([v,l]) => `<button class="${view===v?"on":""}" onclick="go('${v}')">${l}</button>`).join("")}</nav>` : ""}`;
}
window.go = v => { view = v; chatWith = null; groupOpen = null; render(); };

async function render() {
  try { if (!me) me = (await api("/api/me")).user; } catch { me = null; }
  if (!me) return loginView();
  ({ feed: feedView, people: peopleView, groups: groupsView, messages: messagesView,
     alerts: alertsView, profile: profileView }[view] || feedView)();
}

// ---------- Entrada / registro 18+ ----------
function loginView(msg = "") {
  shell(`<h1>La Plaza</h1><p>La red social de los adultos. Publica, haz amigos, únete a grupos y chatea.
    Sin la censura de las demás: el contenido de adultos va marcado y tapado; lo ves 1 segundo gratis y con Premium sin límite.</p>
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
      <button style="width:100%" onclick="verify()">Entrar</button>
    </div></div>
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
    me = d.user; view = "feed"; render();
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
window.founderLogin = async () => { try { me = (await api("/api/founder/login", { method: "POST", body: { pin: document.getElementById("pin").value } })).user; render(); } catch (e) { alert(e.message); } };
window.founderClaim = async () => { try { me = (await api("/api/founder/claim", { method: "POST", body: {
  code: document.getElementById("fcode").value, email: document.getElementById("femail").value, pin: document.getElementById("fpin").value } })).user; render(); } catch (e) { alert(e.message); } };

// ---------- Muro ----------
const payGate = id => `<div class="covered">🔞 Contenido de adultos<br>
  <b>Paga Premium $89 para seguir viendo</b><br>
  <button class="small" onclick="payBox(${id})">Pagar Premium $89</button>
  <div id="paybox-${id}"></div></div>`;
function postCard(p) {
  const media = p.covered ? (p.previewUsed ? payGate(p.id)
      : `<div class="covered">🔞 Contenido de adultos<br>
         <button class="small" onclick="previewPost(${p.id})">Vista previa de 1 segundo</button>
         <div class="muted">Una sola vez. Después, Premium $89.</div></div>`)
    : p.mediaId ? (String(p.mediaMime).startsWith("video")
        ? `<video class="post-media" src="/media/${p.mediaId}" controls playsinline></video>`
        : `<img class="post-media" src="/media/${p.mediaId}" alt="">`) : "";
  return `<article class="card"><div class="row">${avatar(p.authorName, p.authorPhoto)}
    <div class="grow"><b>${esc(p.authorName)}</b> ${p.authorPremium ? '<span class="badge">PREMIUM</span>' : ""}
    <div class="muted">${p.groupName ? esc(p.groupName) + " · " : ""}${new Date(p.createdAt).toLocaleString("es-MX")}${p.adult ? " · 🔞 adultos" : ""}</div></div></div>
    <div id="post-media-${p.id}">${p.body ? `<p>${esc(p.body)}</p>` : ""}${media}</div>
    <div class="actions">
      <button class="ghost small" onclick="likePost(${p.id})">${p.likedByMe ? "❤️" : "🤍"} ${p.likes}</button>
      <button class="ghost small" onclick="toggleComments(${p.id})">💬 ${p.comments}</button>
      <button class="ghost small" onclick="sharePost(${p.id})">↗ Compartir</button>
      <button class="ghost small" onclick="reportTarget('post',${p.id})">🚩 Reportar</button>
      ${p.authorId === me.id || me.founder ? `<button class="ghost small" onclick="deletePost(${p.id})">Borrar</button>` : ""}
    </div><div id="comments-${p.id}"></div></article>`;
}
async function feedView() {
  shell(`<p class="muted">Cargando tu muro…</p>`);
  const [feed, stories] = await Promise.all([
    api(`/api/feed?scope=${scope}${groupOpen ? "&groupId=" + groupOpen : ""}`),
    api("/api/stories").catch(() => ({ stories: [] }))]);
  shell(`
    <div class="stories">${stories.stories.map(s => `<div class="story"><div class="ring">${
      s.covered ? "🔞" : s.mediaId && String(s.mediaMime).startsWith("image") ? `<img src="/media/${s.mediaId}">` : esc((s.authorName || "?")[0])
      }</div>${esc(s.authorName)}</div>`).join("") || '<span class="muted">Sin historias hoy.</span>'}</div>
    <div class="card"><textarea id="postBody" rows="3" placeholder="¿Qué quieres compartir, ${esc(me.name)}?"></textarea>
      <input id="postFile" type="file" accept="image/*,video/*">
      <label class="check"><input type="checkbox" id="postAdult"><span>🔞 Es contenido de adultos (va tapado: gratis ven 1 segundo una vez, Premium sin límite)</span></label>
      <div class="row"><button class="grow" onclick="publish()">Publicar</button>
      <button class="ghost" onclick="publishStory()">Historia 24 h</button></div></div>
    <div class="row"><button class="${scope === "public" ? "" : "ghost"} small" onclick="scope='public';render()">Muro público</button>
    <button class="${scope === "friends" ? "" : "ghost"} small" onclick="scope='friends';render()">Mis amigos</button></div>
    ${feed.posts.map(postCard).join("") || '<div class="card center muted">Todavía no hay publicaciones. Sé el primero.</div>'}`);
}
window.publish = async () => {
  try { const file = document.getElementById("postFile").files[0];
    await api("/api/posts", { method: "POST", body: { body: document.getElementById("postBody").value,
      adult: document.getElementById("postAdult").checked, groupId: groupOpen,
      dataUrl: file ? await fileToDataUrl(file) : null } }); render();
  } catch (e) { alert(e.message); }
};
window.publishStory = async () => {
  try { const file = document.getElementById("postFile").files[0];
    await api("/api/stories", { method: "POST", body: { body: document.getElementById("postBody").value,
      adult: document.getElementById("postAdult").checked, dataUrl: file ? await fileToDataUrl(file) : null } }); render();
  } catch (e) { alert(e.message); }
};
window.likePost = async id => { await api(`/api/posts/${id}/like`, { method: "POST", body: {} }); render(); };
window.sharePost = async id => { await api(`/api/posts/${id}/share`, { method: "POST", body: {} }); alert("Compartido en tu muro."); render(); };
window.deletePost = async id => { if (confirm("¿Borrar esta publicación?")) { await api(`/api/posts/${id}`, { method: "DELETE" }); render(); } };
window.toggleComments = async id => {
  const box = document.getElementById("comments-" + id);
  const d = await api(`/api/posts/${id}/comments`);
  box.innerHTML = d.comments.map(c => `<div class="row" style="margin-top:8px">${avatar(c.authorName, c.authorPhoto)}
    <div><b>${esc(c.authorName)}</b> ${esc(c.body)}</div></div>`).join("") +
    `<div class="row" style="margin-top:8px"><input id="comment-${id}" placeholder="Escribe un comentario">
     <button class="small" onclick="sendComment(${id})">Enviar</button></div>`;
};
window.sendComment = async id => { await api(`/api/posts/${id}/comments`, { method: "POST",
  body: { body: document.getElementById("comment-" + id).value } }); toggleComments(id); };
window.previewPost = async id => {
  const box = document.getElementById("post-media-" + id);
  try {
    const d = await api(`/api/posts/${id}/preview`, { method: "POST", body: {} });
    const media = d.mediaId ? (String(d.mediaMime).startsWith("video")
      ? `<video class="post-media" src="/media/${d.mediaId}" autoplay muted playsinline></video>`
      : `<img class="post-media" src="/media/${d.mediaId}" alt="">`) : "";
    box.innerHTML = `${d.body ? `<p>${esc(d.body)}</p>` : ""}${media}`;
    if (!d.unlimited) setTimeout(() => { box.innerHTML = payGate(id); }, 1000);
  } catch (e) { box.innerHTML = payGate(id); }
};
window.payBox = async id => {
  const box = document.getElementById("paybox-" + id);
  const prem = await api("/api/premium").catch(() => ({}));
  box.innerHTML = `${prem.clabe ? `<p>Transferencia: <b>$89</b> a la CLABE <b>${esc(prem.clabe)}</b>,
      concepto solo <b>plaza</b>.</p>
      <button class="ghost small" onclick="navigator.clipboard.writeText('${esc(prem.clabe)}');alert('CLABE copiada')">Copiar CLABE</button>` : ""}
    ${prem.cardAvailable ? `<button class="small" onclick="payCard()">Pagar con tarjeta $98</button>` : ""}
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
  const d = await api("/api/people");
  shell(`<h2>Gente en La Plaza</h2>` + (d.people.map(u => `<div class="card row">${avatar(u.name, u.photoMediaId)}
    <div class="grow"><b>${esc(u.name)}</b> ${u.premium ? '<span class="badge">PREMIUM</span>' : ""}
    <div class="muted">${esc(u.city)} ${esc(u.bio)}</div></div>
    ${u.isFriend ? `<button class="small" onclick="openChat(${u.id},'${esc(u.name)}')">Mensaje</button>`
      : u.received ? `<button class="small" onclick="acceptFriend(${u.id})">Aceptar</button>`
      : u.sent ? `<span class="muted">Solicitud enviada</span>`
      : `<button class="small" onclick="addFriend(${u.id})">Agregar</button>`}
    <button class="ghost small" onclick="blockUser(${u.id})">Bloquear</button>
    <button class="ghost small" onclick="reportTarget('user',${u.id})">🚩</button></div>`).join("")
    || '<div class="card muted">Todavía no hay más gente. Invita a tus amigos.</div>'));
}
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
        ? `<button class="small" onclick="groupOpen=${g.id};view='feed';render()">Ver publicaciones</button>`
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
  shell(`<h2>${esc(chatWith.name)}</h2>` + d.messages.map(m =>
    `<div class="msg ${m.mine ? "mine" : ""}">${esc(m.body)}</div>`).join("") +
    `<div class="row"><input id="msgBody" placeholder="Escribe un mensaje">
     <button onclick="sendMsg()">Enviar</button></div>`);
}
window.sendMsg = async () => { try { await api(`/api/messages/${chatWith.id}`, { method: "POST",
  body: { body: document.getElementById("msgBody").value } }); render(); } catch (e) { alert(e.message); } };

// ---------- Avisos ----------
async function alertsView() {
  const d = await api("/api/notifications");
  shell(`<h2>Avisos</h2><button class="ghost small" onclick="enablePush()">Activar avisos en este teléfono</button>` +
    (d.notifications.map(n => `<div class="card">${esc(n.body)}<div class="muted">${new Date(n.createdAt).toLocaleString("es-MX")}</div></div>`).join("")
    || '<div class="card muted">Sin avisos.</div>'));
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
async function profileView() {
  const prem = await api("/api/premium").catch(() => ({}));
  shell(`<h2>Mi perfil</h2><div class="card"><div class="row">${avatar(me.name, me.photoMediaId)}
    <div><b>${esc(me.name)}</b> ${me.premium ? '<span class="badge">PREMIUM</span>' : ""}<div class="muted">${esc(me.city)}</div></div></div>
    <input id="pName" value="${esc(me.name)}" placeholder="Nombre">
    <input id="pCity" value="${esc(me.city)}" placeholder="Ciudad">
    <textarea id="pBio" placeholder="Tu bio">${esc(me.bio)}</textarea>
    <label class="muted">Foto de perfil</label><input id="pPhoto" type="file" accept="image/*">
    <button onclick="saveProfile()">Guardar</button></div>
    <div class="card"><h2>Premium $89 al mes</h2>
    <p class="muted">Contenido de adultos sin límite, insignia, historias destacadas y sin anuncios. ${me.premium ? "Ya lo tienes activo." : ""}</p>
    ${prem.clabe ? `<p>Transferencia: <b>$89</b> a la CLABE <b>${esc(prem.clabe)}</b>, concepto solo <b>plaza</b>.</p>
      <button class="ghost" onclick="navigator.clipboard.writeText('${esc(prem.clabe)}');alert('CLABE copiada')">Copiar CLABE</button>` : ""}
    ${prem.cardAvailable ? `<button onclick="payCard()">Pagar con tarjeta $98</button>` : ""}
    ${prem.stripeLink ? `<p><a href="${esc(prem.stripeLink)}">Pagar con tarjeta</a></p>` : ""}
    <p class="muted">Al detectarse tu pago se activa solo. Al vencer sin pago, se corta de inmediato.</p></div>
    ${me.founder ? `<div class="card"><h2>Panel del fundador</h2><div id="admin">Cargando…</div></div>` : ""}
    <p class="center muted">Solo mayores de 18 años · <a href="#" onclick="rulesView();return false">Reglas</a></p>
    <button class="ghost" onclick="logout()">Cerrar sesión</button>`);
  if (me.founder) loadAdmin();
}
window.saveProfile = async () => {
  const file = document.getElementById("pPhoto").files[0];
  if (file) await api("/api/me/photo", { method: "POST", body: { dataUrl: await fileToDataUrl(file) } });
  me = (await api("/api/me", { method: "POST", body: { name: document.getElementById("pName").value,
    city: document.getElementById("pCity").value, bio: document.getElementById("pBio").value,
    } })).user;
  me = (await api("/api/me")).user; alert("Guardado."); render();
};
window.payCard = async () => { const d = await api("/api/premium/checkout", { method: "POST", body: {} }); location.href = d.url; };
window.logout = async () => { await api("/api/auth/logout", { method: "POST", body: {} }); me = null; render(); };
async function loadAdmin() {
  const d = await api("/api/admin/overview");
  document.getElementById("admin").innerHTML =
    `<p>Usuarios: <b>${d.users}</b> · Premium: <b>${d.premium}</b></p>
     <h3>Reportes abiertos (${d.reports.length})</h3>` +
    (d.reports.map(r => `<div class="card">${esc(r.target_type)} #${r.target_id} — ${esc(r.reason)}
      <div class="muted">Reportó ${esc(r.reporter_name)}</div>
      <div class="actions">
      <button class="ghost small" onclick="resolveReport(${r.id},'dismiss')">Descartar</button>
      <button class="ghost small" onclick="resolveReport(${r.id},'hide')">Ocultar contenido</button>
      <button class="small" onclick="resolveReport(${r.id},'suspend')">Suspender cuenta</button></div></div>`).join("")
      || '<p class="muted">Sin reportes.</p>') +
    `<h3>Pagos recientes</h3>` + d.payments.map(p =>
      `<p class="muted">$${p.amount_mxn} · ${esc(p.method)} · ${esc(p.email)} · ${new Date(p.created_at).toLocaleString("es-MX")}</p>`).join("");
}
window.resolveReport = async (id, action) => { await api(`/api/admin/reports/${id}/resolve`, { method: "POST", body: { action } }); render(); };

render();
