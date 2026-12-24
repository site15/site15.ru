-- Аналитика стоимости ответов: во что обошёлся вопрос пользователя.
-- Наружу эти поля не отдаются — они только для разбора затрат (SUM("costUsd")
-- по датам и моделям).

ALTER TABLE "public"."ChatMessage"
    ADD COLUMN IF NOT EXISTS "llmModel" VARCHAR(120),
    ADD COLUMN IF NOT EXISTS "promptTokens" INTEGER,
    ADD COLUMN IF NOT EXISTS "completionTokens" INTEGER,
    ADD COLUMN IF NOT EXISTS "costUsd" NUMERIC(14,8);
