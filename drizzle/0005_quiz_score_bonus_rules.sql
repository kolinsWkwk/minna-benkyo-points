ALTER TABLE `settings` ADD COLUMN `quiz_bonus_rules` text DEFAULT '[]' NOT NULL;
--> statement-breakpoint
ALTER TABLE `study_sessions` ADD COLUMN `quiz_score` integer;
--> statement-breakpoint
ALTER TABLE `study_sessions` ADD COLUMN `quiz_bonus_points` integer DEFAULT 0 NOT NULL;
