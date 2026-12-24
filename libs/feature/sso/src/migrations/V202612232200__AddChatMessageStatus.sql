-- Асинхронная обработка чата: вопрос попадает в БД до того, как начат запрос к
-- LLM, поэтому перезапуск сервера не съедает переписку. Статус живёт на строке
-- пользователя: 'pending' — обработка идёт, 'answered' — ответ записан,
-- 'failed' — ответ не состоялся (текст причины в error).

ALTER TABLE "public"."ChatMessage"
    ADD COLUMN IF NOT EXISTS "status" VARCHAR(20) NOT NULL DEFAULT 'answered',
    ADD COLUMN IF NOT EXISTS "error" TEXT;

-- Подбор осиротевших 'pending' при старте и опрос статуса одной реплики
CREATE INDEX IF NOT EXISTS "IDX_CHAT_MESSAGES__STATUS" ON "public"."ChatMessage" ("status", "createdAt");
