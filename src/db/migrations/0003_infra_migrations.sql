CREATE TABLE `migrations` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`environment_id` text NOT NULL,
	`provider` text NOT NULL,
	`kind` text NOT NULL,
	`status` text NOT NULL,
	`completed_phases` text NOT NULL,
	`config_sha256` text NOT NULL,
	`snapshot_ids` text NOT NULL,
	`details` text NOT NULL,
	`started_at` integer DEFAULT (unixepoch()),
	`updated_at` integer DEFAULT (unixepoch())
);
--> statement-breakpoint
CREATE INDEX `migrations_deployment` ON `migrations` (`project_id`,`environment_id`,`provider`);
