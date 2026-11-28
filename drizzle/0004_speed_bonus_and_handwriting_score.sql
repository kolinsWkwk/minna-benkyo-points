ALTER TABLE `settings` ADD COLUMN `speed_bonus_tiers` text DEFAULT '[]' NOT NULL;
--> statement-breakpoint
ALTER TABLE `settings` ADD COLUMN `neat_threshold` integer DEFAULT 70 NOT NULL;
--> statement-breakpoint
ALTER TABLE `study_sessions` ADD COLUMN `target_minutes` integer;
--> statement-breakpoint
ALTER TABLE `study_sessions` ADD COLUMN `bonus_points` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `study_sessions` ADD COLUMN `handwriting_score` integer;
--> statement-breakpoint
ALTER TABLE `study_sessions` ADD COLUMN `handwriting_comment` text;
