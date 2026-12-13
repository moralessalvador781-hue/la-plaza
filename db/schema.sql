-- La Plaza — esquema (se crea solo al arrancar; ver server/index.js)
CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT '', bio TEXT NOT NULL DEFAULT '', photo_media_id INT,
  birth_date DATE NOT NULL, adult_content_ok BOOLEAN NOT NULL DEFAULT FALSE,
  premium_until TIMESTAMPTZ, is_founder BOOLEAN NOT NULL DEFAULT FALSE,
  suspended BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS login_codes (
  id SERIAL PRIMARY KEY, email TEXT NOT NULL, code_hash TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL, used BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS media (
  id SERIAL PRIMARY KEY, owner_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mime TEXT NOT NULL, data TEXT NOT NULL, adult BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS posts (
  id SERIAL PRIMARY KEY, author_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  group_id INT, body TEXT NOT NULL DEFAULT '', media_id INT REFERENCES media(id),
  adult BOOLEAN NOT NULL DEFAULT FALSE, shared_post_id INT REFERENCES posts(id),
  hidden BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS likes (
  post_id INT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (post_id, user_id));
CREATE TABLE IF NOT EXISTS comments (
  id SERIAL PRIMARY KEY, post_id INT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  author_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE, body TEXT NOT NULL,
  hidden BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS friendships (
  id SERIAL PRIMARY KEY, requester_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  addressee_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending', created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (requester_id, addressee_id));
CREATE TABLE IF NOT EXISTS stories (
  id SERIAL PRIMARY KEY, author_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  media_id INT REFERENCES media(id), body TEXT NOT NULL DEFAULT '',
  adult BOOLEAN NOT NULL DEFAULT FALSE, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS groups (
  id SERIAL PRIMARY KEY, owner_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS group_members (
  group_id INT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (group_id, user_id));
CREATE TABLE IF NOT EXISTS messages (
  id SERIAL PRIMARY KEY, sender_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recipient_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE, body TEXT NOT NULL,
  read_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS notifications (
  id SERIAL PRIMARY KEY, user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, body TEXT NOT NULL, link TEXT NOT NULL DEFAULT '',
  read_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS blocks (
  blocker_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (blocker_id, blocked_id));
CREATE TABLE IF NOT EXISTS reports (
  id SERIAL PRIMARY KEY, reporter_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_type TEXT NOT NULL, target_id INT NOT NULL, reason TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open', created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS payments (
  id SERIAL PRIMARY KEY, user_id INT REFERENCES users(id) ON DELETE SET NULL,
  email TEXT NOT NULL DEFAULT '', amount_mxn INT NOT NULL, method TEXT NOT NULL,
  reference TEXT UNIQUE NOT NULL, status TEXT NOT NULL DEFAULT 'confirmed',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id SERIAL PRIMARY KEY, user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT UNIQUE NOT NULL, keys JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS adult_previews (
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  post_id INT NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  previewed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, post_id));
-- Creadoras (tipo OnlyFans): comisión 21% Salvador / 79% creadora.
ALTER TABLE media ADD COLUMN IF NOT EXISTS private BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS creator_id INT REFERENCES users(id) ON DELETE CASCADE;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_id INT REFERENCES media(id);
ALTER TABLE messages ADD COLUMN IF NOT EXISTS price_mxn INT;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS creator_id INT REFERENCES users(id) ON DELETE CASCADE;
CREATE TABLE IF NOT EXISTS creators (
  user_id INT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  code TEXT UNIQUE NOT NULL, price_mxn INT NOT NULL DEFAULT 149,
  bio TEXT NOT NULL DEFAULT '', clabe TEXT NOT NULL DEFAULT '',
  verification_status TEXT NOT NULL DEFAULT 'pending',
  id_media_id INT REFERENCES media(id), selfie_media_id INT REFERENCES media(id),
  verified_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS creator_subscriptions (
  id SERIAL PRIMARY KEY, creator_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  subscriber_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (creator_id, subscriber_id));
CREATE TABLE IF NOT EXISTS creator_payment_intents (
  id SERIAL PRIMARY KEY, creator_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  payer_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, message_id INT REFERENCES messages(id) ON DELETE CASCADE,
  amount_mxn INT NOT NULL, concept TEXT UNIQUE NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  paid_at TIMESTAMPTZ);
CREATE TABLE IF NOT EXISTS creator_payments (
  id SERIAL PRIMARY KEY, creator_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  payer_id INT REFERENCES users(id) ON DELETE SET NULL, kind TEXT NOT NULL,
  gross_mxn INT NOT NULL, commission_mxn INT NOT NULL, net_mxn INT NOT NULL,
  reference TEXT UNIQUE NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS creator_payout_requests (
  id SERIAL PRIMARY KEY, creator_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount_mxn INT NOT NULL, clabe TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), paid_at TIMESTAMPTZ);
CREATE TABLE IF NOT EXISTS message_unlocks (
  message_id INT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (message_id, user_id));
-- Citas dentro de La Plaza: todo el mundo, México al frente, GPS redondeado.
CREATE TABLE IF NOT EXISTS dating_profiles (
  user_id INT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  display_name TEXT NOT NULL DEFAULT '', gender TEXT NOT NULL DEFAULT '',
  looking_for TEXT NOT NULL DEFAULT 'todos', bio TEXT NOT NULL DEFAULT '',
  photo_media_id INT REFERENCES media(id), photo_adult BOOLEAN NOT NULL DEFAULT FALSE,
  country TEXT NOT NULL DEFAULT 'México', state TEXT NOT NULL DEFAULT '', city TEXT NOT NULL DEFAULT '',
  lat DOUBLE PRECISION, lng DOUBLE PRECISION, interests TEXT NOT NULL DEFAULT '',
  active BOOLEAN NOT NULL DEFAULT TRUE, incognito BOOLEAN NOT NULL DEFAULT FALSE,
  boost_until TIMESTAMPTZ, boost_month TEXT NOT NULL DEFAULT '',
  passport_country TEXT NOT NULL DEFAULT '', passport_city TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS dating_swipes (
  swiper_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (swiper_id, target_id));
CREATE TABLE IF NOT EXISTS dating_messages (
  id SERIAL PRIMARY KEY, sender_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recipient_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE, body TEXT NOT NULL DEFAULT '',
  media_id INT REFERENCES media(id), adult BOOLEAN NOT NULL DEFAULT FALSE,
  read_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS dating_previews (
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  media_id INT NOT NULL REFERENCES media(id) ON DELETE CASCADE,
  previewed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, media_id));
-- Swingers: parejas, unicornios, chicos y cornudos. Solo 18+, consentimiento.
CREATE TABLE IF NOT EXISTS swing_profiles (
  user_id INT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  display_name TEXT NOT NULL DEFAULT '', profile_type TEXT NOT NULL DEFAULT 'pareja',
  partner_name TEXT NOT NULL DEFAULT '', partner_age INT,
  bio TEXT NOT NULL DEFAULT '', seeking TEXT NOT NULL DEFAULT '',
  limits_text TEXT NOT NULL DEFAULT '', rules_text TEXT NOT NULL DEFAULT '',
  photo_media_id INT REFERENCES media(id), photo_adult BOOLEAN NOT NULL DEFAULT FALSE,
  country TEXT NOT NULL DEFAULT 'México', state TEXT NOT NULL DEFAULT '', city TEXT NOT NULL DEFAULT '',
  lat DOUBLE PRECISION, lng DOUBLE PRECISION,
  active BOOLEAN NOT NULL DEFAULT TRUE, boost_until TIMESTAMPTZ, boost_month TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS swing_swipes (
  swiper_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  target_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (swiper_id, target_id));
CREATE TABLE IF NOT EXISTS swing_messages (
  id SERIAL PRIMARY KEY, sender_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  recipient_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE, body TEXT NOT NULL DEFAULT '',
  media_id INT REFERENCES media(id), adult BOOLEAN NOT NULL DEFAULT FALSE,
  read_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
-- Premium: 2 días gratis al registrarse; $69 primeros 3 meses pagados, luego $89.
ALTER TABLE users ADD COLUMN IF NOT EXISTS trial_started_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS premium_payments INT NOT NULL DEFAULT 0;
-- Perfil como el de Facebook: portada y datos (trabajo, estudios, estado civil,
-- cumpleaños solo día/mes, sin año). Todo editable desde «Editar perfil».
ALTER TABLE users ADD COLUMN IF NOT EXISTS cover_media_id INT REFERENCES media(id);
ALTER TABLE users ADD COLUMN IF NOT EXISTS work TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS studies TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS relationship TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS birthday_day INT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS birthday_month INT;
-- Foto de perfil en movimiento: video de 1 segundo a 1:39 al reproducirse, en bucle
-- y sin sonido en el perfil y en los avatares.
ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_video_media_id INT REFERENCES media(id);
ALTER TABLE users ADD COLUMN IF NOT EXISTS profile_video_duration_seconds DOUBLE PRECISION;

-- La Colonia Hot DENTRO de La Plaza: red social 100% gratis (muro propio,
-- historias propias, sin adultos ni Premium). Portada amplia con video
-- ajustable según la toma y gente cercana con GPS redondeado.
ALTER TABLE users ADD COLUMN IF NOT EXISTS cover_video_media_id INT REFERENCES media(id);
ALTER TABLE users ADD COLUMN IF NOT EXISTS cover_video_duration_seconds DOUBLE PRECISION;
ALTER TABLE users ADD COLUMN IF NOT EXISTS cover_pos_x DOUBLE PRECISION NOT NULL DEFAULT 50;
ALTER TABLE users ADD COLUMN IF NOT EXISTS cover_pos_y DOUBLE PRECISION NOT NULL DEFAULT 50;
ALTER TABLE users ADD COLUMN IF NOT EXISTS cover_zoom DOUBLE PRECISION NOT NULL DEFAULT 1;
ALTER TABLE users ADD COLUMN IF NOT EXISTS lat DOUBLE PRECISION;
ALTER TABLE users ADD COLUMN IF NOT EXISTS lng DOUBLE PRECISION;
ALTER TABLE users ADD COLUMN IF NOT EXISTS location_updated_at TIMESTAMPTZ;
ALTER TABLE posts ADD COLUMN IF NOT EXISTS colonia BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE stories ADD COLUMN IF NOT EXISTS colonia BOOLEAN NOT NULL DEFAULT FALSE;


-- Mensaje a todos del fundador: llega como aviso y mensaje, pero NO abre
-- respuesta. Solo escribe al fundador quien él acepte como amigo o a
-- quien él escriba directamente (broadcast=FALSE).
ALTER TABLE messages ADD COLUMN IF NOT EXISTS broadcast BOOLEAN NOT NULL DEFAULT FALSE;
