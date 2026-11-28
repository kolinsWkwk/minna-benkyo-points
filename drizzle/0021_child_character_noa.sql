ALTER TABLE `children` ADD COLUMN `character` text DEFAULT 'kirby' NOT NULL;
--> statement-breakpoint
UPDATE `children` SET `character` = 'noa' WHERE `id` = 2;
