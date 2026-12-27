CREATE TABLE IF NOT EXISTS subjects (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE,
  aliases TEXT,
  topic_id INTEGER
);

CREATE TABLE IF NOT EXISTS inbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id TEXT,
  message_id INTEGER,
  kind TEXT,
  text TEXT,
  file_id TEXT,
  mime_type TEXT,
  file_size INTEGER,
  received_at INTEGER,
  status TEXT DEFAULT 'pending'
);

CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subject_id INTEGER,
  title TEXT,
  details TEXT,
  deadline_iso TEXT,
  deadline_text TEXT,
  deadline_uncertain INTEGER DEFAULT 0,
  priority INTEGER DEFAULT 0,
  task_type TEXT,
  source_msg_id INTEGER,
  topic_id INTEGER,
  status TEXT DEFAULT 'active',
  created_at INTEGER
);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT
);
