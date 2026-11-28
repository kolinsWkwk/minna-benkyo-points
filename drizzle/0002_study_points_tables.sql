DROP TABLE entries;
--> statement-breakpoint
CREATE TABLE settings (
  id INTEGER PRIMARY KEY,
  study_minutes_per_point INTEGER NOT NULL DEFAULT 10,
  points_per_game_minute INTEGER NOT NULL DEFAULT 1,
  parent_pin TEXT
);
--> statement-breakpoint
CREATE TABLE study_sessions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  subject TEXT NOT NULL,
  minutes INTEGER NOT NULL,
  points INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  local_date TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE redemptions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  game_minutes INTEGER NOT NULL,
  points_spent INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
