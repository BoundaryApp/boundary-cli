CREATE TABLE `deploy_records` (
	`id` text PRIMARY KEY NOT NULL,
	`project` text NOT NULL,
	`environment` text NOT NULL,
	`provider` text NOT NULL,
	`command` text NOT NULL,
	`sha` text,
	`ref` text,
	`sha_source` text,
	`on_remote` integer,
	`repo` text,
	`started_at` integer NOT NULL,
	`finished_at` integer,
	`outcome` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `deploy_records_env` ON `deploy_records` (`project`,`environment`,`started_at`);
