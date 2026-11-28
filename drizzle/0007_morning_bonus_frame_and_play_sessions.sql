ALTER TABLE `settings` ADD COLUMN `extension_surcharge_percent` integer DEFAULT 20 NOT NULL;
--> statement-breakpoint
ALTER TABLE `settings` ADD COLUMN `weekday_morning_extension_surcharge_percent` integer;
--> statement-breakpoint
ALTER TABLE `settings` ADD COLUMN `morning_start_hour` integer DEFAULT 5 NOT NULL;
--> statement-breakpoint
ALTER TABLE `settings` ADD COLUMN `morning_end_hour` integer DEFAULT 9 NOT NULL;
--> statement-breakpoint
CREATE TABLE `play_sessions` (
  `id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  `started_at` integer NOT NULL,
  `ended_at` integer,
  `status` text DEFAULT 'active' NOT NULL,
  `initial_minutes` integer NOT NULL,
  `added_minutes` integer DEFAULT 0 NOT NULL,
  `added_cost` integer DEFAULT 0 NOT NULL,
  `penalty_points` integer DEFAULT 0 NOT NULL,
  `surcharge_percent` integer DEFAULT 0 NOT NULL,
  `points_spent` integer DEFAULT 0 NOT NULL,
  `local_date` text NOT NULL
);
