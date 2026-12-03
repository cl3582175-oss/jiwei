CREATE TABLE `eval_cloud_budget_days` (
	`date` text PRIMARY KEY NOT NULL,
	`reserved_usd` real NOT NULL,
	CONSTRAINT "eval_cloud_budget_days_positive" CHECK(typeof("eval_cloud_budget_days"."reserved_usd") IN ('integer','real') AND "eval_cloud_budget_days"."reserved_usd" > 0)
);
