ALTER TABLE `settings` ADD COLUMN `weekday_bonus_percent` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `settings` ADD COLUMN `weekend_bonus_percent` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `study_sessions` ADD COLUMN `day_bonus_points` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `redemptions` ADD COLUMN `local_date` text;
