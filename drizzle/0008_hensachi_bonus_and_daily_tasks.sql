ALTER TABLE `settings` ADD COLUMN `hensachi_bonus_rules` text DEFAULT '[]' NOT NULL;
--> statement-breakpoint
ALTER TABLE `study_sessions` ADD COLUMN `hensachi` real;
--> statement-breakpoint
ALTER TABLE `study_sessions` ADD COLUMN `hensachi_bonus_points` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `study_sessions` ADD COLUMN `hensachi_report_blob_key` text;
--> statement-breakpoint
CREATE TABLE `daily_tasks` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `local_date` text NOT NULL,
  `title` text NOT NULL,
  `subject` text NOT NULL,
  `minutes` integer NOT NULL,
  `status` text DEFAULT 'open' NOT NULL,
  `session_id` integer,
  `created_at` integer NOT NULL
);
