CREATE TABLE `candles` (
	`symbol` text NOT NULL,
	`open_time` integer NOT NULL,
	`close_time` integer NOT NULL,
	`open` text NOT NULL,
	`high` text NOT NULL,
	`low` text NOT NULL,
	`close` text NOT NULL,
	`base_volume` text NOT NULL,
	`quote_volume` text NOT NULL,
	`trade_count` integer NOT NULL,
	`is_closed` integer NOT NULL,
	`source` text NOT NULL,
	`upstream_event_time` integer,
	`received_at` integer NOT NULL,
	`committed_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`symbol`, `open_time`),
	CONSTRAINT "candles_symbol" CHECK("candles"."symbol" IN ('BTCUSDT','ETHUSDT')),
	CONSTRAINT "candles_minute" CHECK("candles"."open_time" >= 0 AND "candles"."open_time" % 60000 = 0 AND "candles"."close_time" = "candles"."open_time" + 59999),
	CONSTRAINT "candles_trade_count" CHECK("candles"."trade_count" >= 0),
	CONSTRAINT "candles_closed" CHECK("candles"."is_closed" IN (0,1)),
	CONSTRAINT "candles_source" CHECK("candles"."source" IN ('REST','WS')),
	CONSTRAINT "candles_decimal_text" CHECK(length("candles"."open") BETWEEN 1 AND 64 AND length("candles"."high") BETWEEN 1 AND 64 AND length("candles"."low") BETWEEN 1 AND 64 AND length("candles"."close") BETWEEN 1 AND 64 AND length("candles"."base_volume") BETWEEN 1 AND 64 AND length("candles"."quote_volume") BETWEEN 1 AND 64 AND "candles"."open" NOT GLOB '*[^0-9.]*' AND "candles"."high" NOT GLOB '*[^0-9.]*' AND "candles"."low" NOT GLOB '*[^0-9.]*' AND "candles"."close" NOT GLOB '*[^0-9.]*' AND "candles"."base_volume" NOT GLOB '*[^0-9.]*' AND "candles"."quote_volume" NOT GLOB '*[^0-9.]*' AND "candles"."open" NOT GLOB '*.*.*' AND "candles"."high" NOT GLOB '*.*.*' AND "candles"."low" NOT GLOB '*.*.*' AND "candles"."close" NOT GLOB '*.*.*' AND "candles"."base_volume" NOT GLOB '*.*.*' AND "candles"."quote_volume" NOT GLOB '*.*.*' AND substr("candles"."open",1,1) <> '.' AND substr("candles"."high",1,1) <> '.' AND substr("candles"."low",1,1) <> '.' AND substr("candles"."close",1,1) <> '.' AND substr("candles"."base_volume",1,1) <> '.' AND substr("candles"."quote_volume",1,1) <> '.' AND substr("candles"."open",-1,1) <> '.' AND substr("candles"."high",-1,1) <> '.' AND substr("candles"."low",-1,1) <> '.' AND substr("candles"."close",-1,1) <> '.' AND substr("candles"."base_volume",-1,1) <> '.' AND substr("candles"."quote_volume",-1,1) <> '.' AND (substr("candles"."open",1,1) <> '0' OR length("candles"."open") = 1 OR substr("candles"."open",2,1) = '.') AND (substr("candles"."high",1,1) <> '0' OR length("candles"."high") = 1 OR substr("candles"."high",2,1) = '.') AND (substr("candles"."low",1,1) <> '0' OR length("candles"."low") = 1 OR substr("candles"."low",2,1) = '.') AND (substr("candles"."close",1,1) <> '0' OR length("candles"."close") = 1 OR substr("candles"."close",2,1) = '.') AND (substr("candles"."base_volume",1,1) <> '0' OR length("candles"."base_volume") = 1 OR substr("candles"."base_volume",2,1) = '.') AND (substr("candles"."quote_volume",1,1) <> '0' OR length("candles"."quote_volume") = 1 OR substr("candles"."quote_volume",2,1) = '.')),
	CONSTRAINT "candles_numeric_bounds" CHECK(CAST("candles"."open" AS NUMERIC) > 0 AND CAST("candles"."high" AS NUMERIC) > 0 AND CAST("candles"."low" AS NUMERIC) > 0 AND CAST("candles"."close" AS NUMERIC) > 0 AND CAST("candles"."base_volume" AS NUMERIC) >= 0 AND CAST("candles"."quote_volume" AS NUMERIC) >= 0 AND CAST("candles"."low" AS NUMERIC) <= CAST("candles"."open" AS NUMERIC) AND CAST("candles"."low" AS NUMERIC) <= CAST("candles"."close" AS NUMERIC) AND CAST("candles"."open" AS NUMERIC) <= CAST("candles"."high" AS NUMERIC) AND CAST("candles"."close" AS NUMERIC) <= CAST("candles"."high" AS NUMERIC))
);
--> statement-breakpoint
CREATE INDEX `candles_symbol_closed_open_idx` ON `candles` (`symbol`,`is_closed`,`open_time`);--> statement-breakpoint
CREATE TABLE `change_sequence` (
	`id` integer PRIMARY KEY NOT NULL,
	`sequence` integer NOT NULL,
	`committed_at` integer NOT NULL,
	CONSTRAINT "change_sequence_singleton" CHECK("change_sequence"."id" = 1),
	CONSTRAINT "change_sequence_nonnegative" CHECK("change_sequence"."sequence" >= 0)
);
--> statement-breakpoint
CREATE TABLE `collector_service_state` (
	`id` integer PRIMARY KEY NOT NULL,
	`phase` text NOT NULL,
	`phase_since` integer NOT NULL,
	`transition_seq` integer DEFAULT 0 NOT NULL,
	`heartbeat_at` integer,
	`pid` integer,
	`ws_connected_since` integer,
	`ws_last_message_at` integer,
	`reconnect_count` integer DEFAULT 0 NOT NULL,
	`last_error_code` text,
	`last_error_message` text,
	`last_error_at` integer,
	`lease_owner` text,
	`lease_token` text,
	`lease_epoch` integer DEFAULT 0 NOT NULL,
	`lease_expires_at` integer,
	`started_at` integer,
	`stopped_at` integer,
	`updated_at` integer NOT NULL,
	CONSTRAINT "collector_service_error_length" CHECK("collector_service_state"."last_error_message" IS NULL OR length("collector_service_state"."last_error_message") <= 1024),
	CONSTRAINT "collector_service_singleton" CHECK("collector_service_state"."id" = 1),
	CONSTRAINT "collector_service_phase" CHECK("collector_service_state"."phase" IN ('STARTING','BACKFILLING','CONNECTING','LIVE','DEGRADED','RECONNECTING','ERROR','STOPPED'))
);
--> statement-breakpoint
CREATE TABLE `collector_symbol_state` (
	`symbol` text PRIMARY KEY NOT NULL,
	`backfill_started_at` integer,
	`backfill_target_open_time` integer,
	`backfill_reached_open_time` integer,
	`backfill_completed_at` integer,
	`recovery_scan_cursor` integer,
	`recovered_count` integer DEFAULT 0 NOT NULL,
	`last_received_open_time` integer,
	`last_committed_open_time` integer,
	`last_closed_open_time` integer,
	`updated_at` integer NOT NULL,
	CONSTRAINT "collector_symbol" CHECK("collector_symbol_state"."symbol" IN ('BTCUSDT','ETHUSDT')),
	CONSTRAINT "collector_symbol_recovered" CHECK("collector_symbol_state"."recovered_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE `metric_samples` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`symbol` text NOT NULL,
	`kind` text NOT NULL,
	`value` integer NOT NULL,
	`observed_at` integer NOT NULL,
	FOREIGN KEY (`symbol`) REFERENCES `collector_symbol_state`(`symbol`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "metric_symbol" CHECK("metric_samples"."symbol" IN ('BTCUSDT','ETHUSDT')),
	CONSTRAINT "metric_kind" CHECK("metric_samples"."kind" IN ('WS_MESSAGES','INGESTION_LATENCY_MS')),
	CONSTRAINT "metric_value" CHECK("metric_samples"."value" >= 0)
);
--> statement-breakpoint
CREATE INDEX `metric_kind_time_idx` ON `metric_samples` (`kind`,`observed_at`);--> statement-breakpoint
CREATE TABLE `pipeline_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`symbol` text,
	`severity` text NOT NULL,
	`code` text NOT NULL,
	`message` text NOT NULL,
	`details_json` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`symbol`) REFERENCES `collector_symbol_state`(`symbol`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "pipeline_event_symbol" CHECK("pipeline_events"."symbol" IS NULL OR "pipeline_events"."symbol" IN ('BTCUSDT','ETHUSDT')),
	CONSTRAINT "pipeline_event_level" CHECK("pipeline_events"."severity" IN ('INFO','WARN','ERROR')),
	CONSTRAINT "pipeline_event_bounds" CHECK(length("pipeline_events"."message") <= 1024 AND ("pipeline_events"."details_json" IS NULL OR length("pipeline_events"."details_json") <= 4096))
);
--> statement-breakpoint
CREATE INDEX `pipeline_events_created_idx` ON `pipeline_events` (`created_at`);