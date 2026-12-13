# La Plaza — red social solo para mayores de 18 años

Red social tipo Facebook, propia: muro público y de amigos, publicaciones
con foto/video, me gusta, comentarios, compartir, historias 24 h, grupos,
amigos (solicitud/aceptar), mensajes privados entre amigos, notificaciones
en la app y push web, PWA instalable, español, teléfono primero.

## 🔥 La Colonia Hot (dentro de La Plaza, 100% gratis)
Sección social gratuita para todos los registrados, como Facebook: noticias
con publicaciones de amigos (o de toda la colonia), historias propias 24 h,
agregarse como amigos (bienvenida «Agregar a todos» al registrarse), grupos,
mensajes, avisos, gente cercana con GPS redondeado, video de perfil de
1 segundo a 1:39 y portada amplia con video ajustable según la toma
(arrastrar + zoom). Sin adultos ni Premium en esta sección; La Plaza sigue
con su Premium, Citas, Swingers y Creadoras.

## Reglas firmes (acordadas)
- **Solo 18+**: registro correo + código con fecha de nacimiento obligatoria;
  el servidor rechaza menores de 18. Aceptación de reglas al registrarse.
- **Contenido de adultos** permitido entre adultos, siempre marcado: se
  muestra tapado y solo lo ven cuentas 18+ que lo activen en ajustes.
  Contenido sin marcar reportado pasa a revisión (queda tapado).
- **Lo ilegal se bloquea**: menores, contenido sin consentimiento y delitos.
  Reportar publicación/comentario/cuenta, bloquear usuario, cola de revisión
  y suspensión/borrado en el panel del fundador, registro de reportes.
- Nada de «sin censura al 100%».

## Dinero
- **2 días gratis de Premium al registrarse** (solo 18+, una sola vez por
  cuenta/correo, sin tarjeta); al terminar se corta solo.
- Después **Premium $69 MXN/mes los primeros 3 meses pagados y $89 en
  adelante**: transferencia con concepto exacto **«plaza»** (CLABE visible,
  detección SPEI por Gmail acepta $69 o $89 según el mes del usuario),
  tarjeta **$76 promo / $98 normal** (comisión incluida, neto $69/$89)
  por Stripe Checkout + webhook.
- Todo automático, sin aprobación: al detectarse el pago se activa solo;
  **al vencer sin pago se corta de inmediato** (barrido cada minuto y
  `/api/cron/sweep` para UptimeRobot).
- Fundador: acceso total gratis de por vida. Reclamar con `FOUNDER_CLAIM_CODE`
  y crear PIN; sesión ~10 años, sin claves en su teléfono.

## Correr local
```sh
npm install
PG_MEM=1 FOUNDER_CLAIM_CODE=test-founder PORT=3100 node server/index.js
BASE=http://localhost:3100 npm run test:e2e
```
`PG_MEM=1` usa base en memoria solo para pruebas. En producción va
`DATABASE_URL` de Neon; el esquema se crea solo al arrancar.

## Despliegue (lo hace el agente principal con navegador)
1. Crear repo `la-plaza` y subir este código (sin `node_modules`).
2. Neon: proyecto/base nueva `la-plaza`; copiar `DATABASE_URL` (pooled).
3. Render: New → Blueprint con `render.yaml` (servicio `la-plaza`, plan Free).
   Si el subdominio está ocupado, ajustar `PUBLIC_BASE_URL`.
4. Environment: copiar de `ejercicio-y-nutricion` Stripe, `PAYMENT_CLABE`,
   Gmail y Brevo; generar `FOUNDER_CLAIM_CODE`, `CRON_SECRET` y llaves VAPID
   nuevas (`npx web-push generate-vapid-keys`).
5. Stripe: webhook a `https://<dominio>/webhooks/stripe`
   (`checkout.session.completed`) y guardar `STRIPE_WEBHOOK_SECRET`.
6. UptimeRobot: `/health` cada 5 min y `/api/cron/sweep?secret=<CRON_SECRET>`.
7. Entregar a Salvador el código de fundador para que cree su PIN.

## Variables de entorno
Ver `.env.example` (solo nombres). Nunca subir valores al repo ni al chat.

## Notas
- Media: foto sin límite para el usuario (el cliente la comprime sola a
  1600 px JPEG 0.85 antes de subir), video máx. 100 MB, guardada en Postgres (base64) y
  servida con sesión; la de adultos exige ajuste activado. Para crecer,
  mover a Backblaze B2 como Ejercicio y Nutrición.
- El webhook de Stripe valida firma cuando el cuerpo llega crudo; el barrido
  y el registro de pagos evitan activaciones dobles (referencia única).

## Creadoras (79/21) y Citas mundial
- **Creadoras**: verificación 18+ con identificación + selfie (privadas, solo
  fundador), precio mensual que ella elige (mín. $89), publicaciones solo
  suscriptores con previa de 1 segundo una vez, mensajes pagados (PPV).
  Cobro solo por transferencia a la CLABE de Salvador con concepto único
  `plaza`+código (detección SPEI automática); tarjeta no (Stripe prohíbe
  adultos). Reparto exacto: **79% creadora / 21% Salvador** (suscripciones y mensajes pagados; fundador 100% sin comisión). Ella pide su
  pago a su CLABE y el fundador marca «Ya le pagué»; la app lleva la cuenta.
  Corte inmediato al vencer sin pago.
- **Citas dentro de La Plaza**: todo el mundo, México al frente (español,
  estados y ciudades de México primero, precios en pesos). GPS con permiso
  redondeado ~1 km, distancia «a X km», gente cercana primero; sin permiso,
  ciudad a mano. Gratis 15 swipes/día y 1 Super Like, likes tapados sin
  identidad; Premium desbloquea todo (likes, Boost, pasaporte por
  ciudad/país, incógnito, retroceder, sin límite). Match y chat entre
  match, foto de adultos con previa de 1 segundo una vez y luego Premium.

## Swingers 🔥
- Sección dentro de La Plaza: perfiles **pareja, chica unicornio, chico y
  cornudo** (con su pareja), foto, edad, ciudad/GPS redondeado ~1 km,
  distancia, qué buscan (etiquetas: intercambio, trío, ver, etc.), límites
  y reglas escritos. México al frente, abierta al mundo.
- Deslizar/me gusta, match mutuo antes de chatear, chat entre match sin
  censura entre adultos (gratis texto; Premium chat completo con fotos),
  foto de adultos con previa de 1 segundo una vez y luego Premium.
- Gratis: ver perfiles, filtro por tipo y 15 me gusta/día. Premium: likes
  con identidad, filtros completos (distancia, qué buscan, país/ciudad),
  Boost y sin límite. Fundador todo gratis.
- Consentimiento al frente (aceptación obligatoria al crear perfil, también
  la pareja debe ser 18+): reportar/bloquear/suspender. Nada de servicios
  sexuales pagados ni anuncios de prostitución: es conocer gente.
