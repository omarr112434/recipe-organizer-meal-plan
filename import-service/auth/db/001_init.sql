-- Auth database schema (database "auth"). Run as neondb_owner, never as auth_app.
-- The database is the LAST line of defence: even if the backend has a bug, these rules
-- stop bad data from being stored. The backend checks the same rules first, with clear messages.
--
-- Secrets are never stored in plain text:
--   passwords       -> bcrypt hash (slow on purpose)
--   email codes     -> HMAC-SHA-256 with a server secret (64 hex chars)
--   refresh tokens  -> SHA-256 of a long random value (64 hex chars)
--   trusted devices -> SHA-256 of a long random value (64 hex chars)

BEGIN;

-- ---------------------------------------------------------------------------------------------
-- users: one row per person
-- ---------------------------------------------------------------------------------------------
CREATE TABLE users (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  email               text        NOT NULL,
  display_name        text        NOT NULL,
  password_hash       text        NOT NULL,
  role                text        NOT NULL DEFAULT 'user',
  email_verified_at   timestamptz,
  failed_login_count  integer     NOT NULL DEFAULT 0,
  locked_until        timestamptz,
  password_changed_at timestamptz NOT NULL DEFAULT now(),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT users_email_unique    UNIQUE (email),
  -- stored lower-case and trimmed, so "Ahmed@X.com" and "ahmed@x.com" are one account
  CONSTRAINT users_email_format    CHECK (email = lower(btrim(email))
                                          AND char_length(email) BETWEEN 6 AND 254
                                          AND email ~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$'),
  CONSTRAINT users_name_length     CHECK (display_name = btrim(display_name)
                                          AND char_length(display_name) BETWEEN 1 AND 60),
  -- only a real bcrypt hash can be stored, never a plain password by mistake
  CONSTRAINT users_password_bcrypt CHECK (password_hash ~ '^\$2[aby]\$(1[0-4])\$[./A-Za-z0-9]{53}$'),
  CONSTRAINT users_role_allowed    CHECK (role IN ('user', 'admin')),
  CONSTRAINT users_failed_count    CHECK (failed_login_count BETWEEN 0 AND 1000)
);

-- ---------------------------------------------------------------------------------------------
-- email_codes: 6-digit codes sent by email (sign-up verification and login MFA)
-- ---------------------------------------------------------------------------------------------
CREATE TABLE email_codes (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  purpose     text        NOT NULL,
  code_hash   text        NOT NULL,
  attempts    smallint    NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  consumed_at timestamptz,

  CONSTRAINT email_codes_purpose  CHECK (purpose IN ('verify_email', 'login')),
  CONSTRAINT email_codes_hash     CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT email_codes_attempts CHECK (attempts BETWEEN 0 AND 5),
  -- a code can never live longer than 15 minutes, whatever the backend asks for
  CONSTRAINT email_codes_expiry   CHECK (expires_at > created_at
                                         AND expires_at <= created_at + interval '15 minutes')
);
CREATE INDEX email_codes_active ON email_codes (user_id, purpose) WHERE consumed_at IS NULL;

-- ---------------------------------------------------------------------------------------------
-- refresh_tokens: long-lived "stay logged in" tokens, so they can be cancelled
-- family_id groups every token made by rotation from one login (reuse detection)
-- ---------------------------------------------------------------------------------------------
CREATE TABLE refresh_tokens (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  family_id      uuid        NOT NULL,
  token_hash     text        NOT NULL,
  replaced_by    uuid        REFERENCES refresh_tokens (id) ON DELETE SET NULL,
  user_agent     text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  expires_at     timestamptz NOT NULL,
  revoked_at     timestamptz,
  revoked_reason text,

  CONSTRAINT refresh_tokens_hash_unique UNIQUE (token_hash),
  CONSTRAINT refresh_tokens_hash        CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT refresh_tokens_agent       CHECK (user_agent IS NULL OR char_length(user_agent) <= 200),
  CONSTRAINT refresh_tokens_expiry      CHECK (expires_at > created_at
                                               AND expires_at <= created_at + interval '7 days'),
  CONSTRAINT refresh_tokens_reason      CHECK (revoked_reason IS NULL OR revoked_reason IN
                                               ('logout', 'rotated', 'reuse_detected', 'password_change',
                                                'admin', 'logout_all')),
  CONSTRAINT refresh_tokens_revoked     CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL))
);
CREATE INDEX refresh_tokens_user   ON refresh_tokens (user_id);
CREATE INDEX refresh_tokens_family ON refresh_tokens (family_id);

-- ---------------------------------------------------------------------------------------------
-- trusted_devices: browsers allowed to skip the login email code until expires_at
-- ---------------------------------------------------------------------------------------------
CREATE TABLE trusted_devices (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid        NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  token_hash  text        NOT NULL,
  user_agent  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz,

  CONSTRAINT trusted_devices_hash_unique UNIQUE (token_hash),
  CONSTRAINT trusted_devices_hash        CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT trusted_devices_agent       CHECK (user_agent IS NULL OR char_length(user_agent) <= 200),
  -- "trust this device" can never be longer than 2 days
  CONSTRAINT trusted_devices_expiry      CHECK (expires_at > created_at
                                                AND expires_at <= created_at + interval '2 days')
);
CREATE INDEX trusted_devices_user ON trusted_devices (user_id);

-- ---------------------------------------------------------------------------------------------
-- login_attempts: every login try, for brute-force blocking and as security evidence
-- append-only for the app: auth_app may add rows but never edit or delete them (see below)
-- ---------------------------------------------------------------------------------------------
CREATE TABLE login_attempts (
  id         bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email      text        NOT NULL,
  user_id    uuid        REFERENCES users (id) ON DELETE SET NULL,
  ip         inet,
  success    boolean     NOT NULL,
  reason     text        NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT login_attempts_email  CHECK (char_length(email) <= 254),
  CONSTRAINT login_attempts_reason CHECK (reason IN
    ('ok', 'bad_credentials', 'locked', 'unverified', 'code_sent', 'code_ok', 'code_failed',
     'rate_limited', 'trusted_device')),
  CONSTRAINT login_attempts_result CHECK (success = (reason IN ('ok', 'code_ok', 'trusted_device')))
);
CREATE INDEX login_attempts_email_time ON login_attempts (email, created_at DESC);
CREATE INDEX login_attempts_ip_time    ON login_attempts (ip, created_at DESC);

-- keep users.updated_at correct without trusting the backend to set it
CREATE FUNCTION set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
CREATE TRIGGER users_updated_at BEFORE UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------------------------
-- Rights for the API user (default privileges already gave SELECT/INSERT/UPDATE/DELETE)
-- ---------------------------------------------------------------------------------------------
-- the security log is append-only: a compromised API cannot hide its tracks
REVOKE UPDATE, DELETE, TRUNCATE ON login_attempts FROM auth_app;
-- the API never needs to run or change the trigger function
REVOKE ALL ON FUNCTION set_updated_at() FROM PUBLIC;

COMMIT;
