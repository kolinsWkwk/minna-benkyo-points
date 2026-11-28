UPDATE `daily_tasks` SET `status` = 'open', `session_id` = NULL WHERE `status` = 'done' AND `session_id` IS NOT NULL AND `session_id` NOT IN (SELECT `id` FROM `study_sessions`);
