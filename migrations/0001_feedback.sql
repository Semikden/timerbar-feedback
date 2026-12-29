-- Таймер-бар · книга отзывов: таблица обращений
-- Применить удалённо (база timerbar-db):
--   wrangler d1 execute timerbar-db --file=migrations/0001_feedback.sql --remote
-- Локально (для wrangler pages dev):
--   wrangler d1 execute timerbar-db --local --file=migrations/0001_feedback.sql --persist-to <папка>

CREATE TABLE IF NOT EXISTS feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT ''
    CHECK (type IN ('complaint', 'suggestion', 'gratitude', 'review')),
  name TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  message TEXT NOT NULL DEFAULT '',
  consent INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'sent', 'failed', 'spam')),
  channel TEXT NOT NULL DEFAULT '',
  sent_at TEXT,
  error TEXT,
  ip_hash TEXT NOT NULL DEFAULT ''
);

-- Для ограничения частоты: выборка по хэшу IP за последние 10 минут
CREATE INDEX IF NOT EXISTS idx_feedback_ip_created
  ON feedback (ip_hash, created_at);

-- Для просмотра свежих обращений в админке
CREATE INDEX IF NOT EXISTS idx_feedback_created
  ON feedback (created_at);
