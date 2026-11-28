CREATE TABLE `problem_records` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `session_id` integer NOT NULL,
  `local_date` text NOT NULL,
  `subject` text NOT NULL,
  `label` text NOT NULL,
  `attempts` integer NOT NULL,
  `outcome` text NOT NULL,
  `created_at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `daily_tasks` ADD COLUMN `is_auto` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
CREATE TABLE `long_tasks` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `title` text NOT NULL,
  `subject` text,
  `total_steps` integer NOT NULL,
  `done_steps` integer DEFAULT 0 NOT NULL,
  `status` text DEFAULT 'active' NOT NULL,
  `created_at` integer NOT NULL,
  `finished_at` integer
);
