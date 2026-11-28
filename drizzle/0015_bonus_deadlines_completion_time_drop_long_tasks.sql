ALTER TABLE `settings` ADD COLUMN `weekday_bonus_deadline` text;
--> statement-breakpoint
ALTER TABLE `settings` ADD COLUMN `weekend_bonus_deadline` text;
--> statement-breakpoint
ALTER TABLE `study_sessions` ADD COLUMN `completed_at` integer;
--> statement-breakpoint
DROP TABLE IF EXISTS `long_tasks`;
