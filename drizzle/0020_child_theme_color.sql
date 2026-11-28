ALTER TABLE `children` ADD COLUMN `theme_color` text DEFAULT 'pink' NOT NULL;
--> statement-breakpoint
UPDATE `children` SET `theme_color` = 'blue' WHERE `id` = (SELECT `id` FROM `children` ORDER BY `id` ASC LIMIT 1 OFFSET 1);
