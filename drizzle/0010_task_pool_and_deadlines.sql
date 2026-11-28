CREATE TABLE `task_pool` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `title` text NOT NULL,
  `subject` text NOT NULL,
  `minutes` integer NOT NULL,
  `due_date` text,
  `created_at` integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE `daily_tasks` ADD COLUMN `pool_id` integer;
--> statement-breakpoint
ALTER TABLE `daily_tasks` ADD COLUMN `due_date` text;
