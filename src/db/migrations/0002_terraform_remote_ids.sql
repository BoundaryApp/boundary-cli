CREATE TABLE `terraform_remote_ids` (
	`id` text PRIMARY KEY NOT NULL,
	`project_id` text NOT NULL,
	`environment_id` text NOT NULL,
	`provider` text NOT NULL,
	`terraform_address` text NOT NULL,
	`remote_id` text NOT NULL,
	`source` text NOT NULL,
	`updated_at` integer DEFAULT (unixepoch())
);
--> statement-breakpoint
CREATE UNIQUE INDEX `terraform_remote_ids_unique` ON `terraform_remote_ids` (`project_id`,`environment_id`,`provider`,`terraform_address`);
