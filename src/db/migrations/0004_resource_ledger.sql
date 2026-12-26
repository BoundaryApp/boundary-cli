CREATE TABLE `resource_ledger` (
	`id` text PRIMARY KEY NOT NULL,
	`project` text NOT NULL,
	`environment` text NOT NULL,
	`provider` text NOT NULL,
	`account` text,
	`resource_type` text NOT NULL,
	`remote_id` text NOT NULL,
	`terraform_address` text,
	`name` text,
	`region` text,
	`created_at` integer NOT NULL,
	`destroyed_at` integer,
	`source` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `resource_ledger_owner` ON `resource_ledger` (`project`,`environment`,`provider`);
--> statement-breakpoint
CREATE UNIQUE INDEX `resource_ledger_identity` ON `resource_ledger` (`provider`,`resource_type`,`remote_id`,`created_at`);
--> statement-breakpoint
CREATE TABLE `resource_ledger_segments` (
	`id` text PRIMARY KEY NOT NULL,
	`ledger_id` text NOT NULL,
	`starts_at` integer NOT NULL,
	`ends_at` integer,
	`price_key` text,
	`quantity` real NOT NULL,
	FOREIGN KEY (`ledger_id`) REFERENCES `resource_ledger`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `resource_ledger_segments_ledger` ON `resource_ledger_segments` (`ledger_id`);
--> statement-breakpoint
CREATE TABLE `cost_backfills` (
	`project` text NOT NULL,
	`environment` text NOT NULL,
	`ran_at` integer NOT NULL,
	PRIMARY KEY(`project`, `environment`)
);
