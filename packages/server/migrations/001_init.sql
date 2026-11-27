-- Le module de messagerie possède ses propres tables (préfixe chat_) et ne
-- suppose rien sur les utilisateurs de l'application hôte : pas de clé étrangère
-- vers une table users. Les noms sont conservés tels qu'ils étaient à l'envoi.

CREATE TABLE chat_conversations (
  id          text PRIMARY KEY,                     -- libre : "order:4521" ou un uuid
  type        text NOT NULL CHECK (type IN ('direct', 'group')),
  title       text,
  direct_key  text UNIQUE,                          -- empêche les doublons de messages directs
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE chat_participants (
  conversation_id text   NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
  user_id         text   NOT NULL,
  user_name       text   NOT NULL,
  role            text   NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'member')),
  -- L'état est PAR participant : archiver ou supprimer « pour moi » ne touche que ma ligne
  state           text   NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'archived', 'deleted', 'left')),
  cleared_seq     bigint NOT NULL DEFAULT 0,        -- je ne vois pas les messages <= cleared_seq
  last_read_seq   bigint NOT NULL DEFAULT 0,        -- prépare les messages non lus
  joined_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (conversation_id, user_id)
);
CREATE INDEX chat_participants_user_idx ON chat_participants (user_id, state);

CREATE TABLE chat_messages (
  seq             bigserial PRIMARY KEY,            -- ordre strict, même à la même milliseconde
  id              uuid   NOT NULL UNIQUE,
  conversation_id text   NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
  author_id       text   NOT NULL,
  author_name     text   NOT NULL,
  text            text   NOT NULL,
  sent_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX chat_messages_conversation_idx ON chat_messages (conversation_id, seq DESC);
