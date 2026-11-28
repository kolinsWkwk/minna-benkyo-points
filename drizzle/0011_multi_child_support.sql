CREATE TABLE `children` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `name` text NOT NULL,
  `created_at` integer NOT NULL
);
--> statement-breakpoint
INSERT INTO `children` (`id`, `name`, `created_at`) VALUES (1, '子ども', 1764300000000);
--> statement-breakpoint
ALTER TABLE `settings` ADD COLUMN `child_id` integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE `study_sessions` ADD COLUMN `child_id` integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE `redemptions` ADD COLUMN `child_id` integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE `play_sessions` ADD COLUMN `child_id` integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE `daily_tasks` ADD COLUMN `child_id` integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE `task_pool` ADD COLUMN `child_id` integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE `problem_records` ADD COLUMN `child_id` integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE `long_tasks` ADD COLUMN `child_id` integer DEFAULT 1 NOT NULL;
