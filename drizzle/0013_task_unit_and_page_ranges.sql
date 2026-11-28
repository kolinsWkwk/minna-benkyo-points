ALTER TABLE `task_pool` ADD COLUMN `unit_name` text;
--> statement-breakpoint
ALTER TABLE `task_pool` ADD COLUMN `range_from` integer;
--> statement-breakpoint
ALTER TABLE `task_pool` ADD COLUMN `range_to` integer;
--> statement-breakpoint
ALTER TABLE `task_pool` ADD COLUMN `round_number` integer;
--> statement-breakpoint
ALTER TABLE `daily_tasks` ADD COLUMN `unit_name` text;
--> statement-breakpoint
ALTER TABLE `daily_tasks` ADD COLUMN `range_from` integer;
--> statement-breakpoint
ALTER TABLE `daily_tasks` ADD COLUMN `range_to` integer;
--> statement-breakpoint
ALTER TABLE `daily_tasks` ADD COLUMN `round_number` integer;
