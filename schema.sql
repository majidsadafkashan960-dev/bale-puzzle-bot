CREATE TABLE IF NOT EXISTS users (
  bale_user_id TEXT PRIMARY KEY,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  tokens INTEGER DEFAULT 0,
  total_score INTEGER DEFAULT 0,
  state TEXT DEFAULT NULL,
  state_data TEXT DEFAULT NULL,
  is_banned INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS games (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bale_user_id TEXT NOT NULL,
  status TEXT DEFAULT 'active',
  board_state TEXT,
  score INTEGER DEFAULT 0,
  started_at TEXT DEFAULT (datetime('now')),
  expires_at TEXT,
  completed_at TEXT
);

CREATE TABLE IF NOT EXISTS transactions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bale_user_id TEXT NOT NULL,
  type TEXT NOT NULL,
  amount INTEGER NOT NULL,
  tokens INTEGER DEFAULT 0,
  status TEXT DEFAULT 'pending',
  reference_id TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS withdrawals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  bale_user_id TEXT NOT NULL,
  tokens INTEGER NOT NULL,
  amount INTEGER NOT NULL,
  iban TEXT NOT NULL,
  status TEXT DEFAULT 'pending',
  created_at TEXT DEFAULT (datetime('now')),
  processed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_games_user ON games(bale_user_id, status);
CREATE INDEX IF NOT EXISTS idx_games_expires ON games(status, expires_at);
CREATE INDEX IF NOT EXISTS idx_transactions_user ON transactions(bale_user_id);
CREATE INDEX IF NOT EXISTS idx_withdrawals_status ON withdrawals(status);
