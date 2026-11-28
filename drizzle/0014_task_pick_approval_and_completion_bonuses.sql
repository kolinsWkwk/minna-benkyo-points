ALTER TABLE `daily_tasks` ADD COLUMN `approval_status` text DEFAULT 'approved' NOT NULL;
--> statement-breakpoint
ALTER TABLE `settings` ADD COLUMN `subject_complete_bonus_points` integer DEFAULT 10 NOT NULL;
--> statement-breakpoint
ALTER TABLE `settings` ADD COLUMN `all_complete_bonus_points` integer DEFAULT 15 NOT NULL;
--> statement-breakpoint
CREATE TABLE `bonus_grants` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`child_id` integer DEFAULT 1 NOT NULL,
	`local_date` text NOT NULL,
	`kind` text NOT NULL,
	`subject` text,
	`points` integer NOT NULL,
	`created_at` integer NOT NULL
);
