-- Chat sessions and messages for landing chatbot

CREATE TABLE IF NOT EXISTS "public"."ChatSession" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "userId" VARCHAR(255) NOT NULL,
    "tenantId" UUID,
    "createdAt" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PK_CHAT_SESSIONS" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "IDX_CHAT_SESSIONS__USER_ID" ON "public"."ChatSession" ("userId");
CREATE INDEX IF NOT EXISTS "IDX_CHAT_SESSIONS__TENANT_ID" ON "public"."ChatSession" ("tenantId");

CREATE TABLE IF NOT EXISTS "public"."ChatMessage" (
    "id" UUID NOT NULL DEFAULT uuid_generate_v4(),
    "sessionId" UUID NOT NULL,
    "role" VARCHAR(20) NOT NULL,
    "content" TEXT NOT NULL,
    "sources" JSONB,
    "steps" JSONB,
    "createdAt" TIMESTAMP(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PK_CHAT_MESSAGES" PRIMARY KEY ("id"),
    CONSTRAINT "FK_CHAT_MESSAGES_SESSION" FOREIGN KEY ("sessionId") REFERENCES "public"."ChatSession"("id") ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS "IDX_CHAT_MESSAGES__SESSION_ID" ON "public"."ChatMessage" ("sessionId");
CREATE INDEX IF NOT EXISTS "IDX_CHAT_MESSAGES__CREATED_AT" ON "public"."ChatMessage" ("createdAt");
