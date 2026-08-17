CREATE TABLE `historical_candles` (
	`symbol` text NOT NULL,
	`interval` text NOT NULL,
	`open_time` integer NOT NULL,
	`close_time` integer NOT NULL,
	`open` text NOT NULL,
	`high` text NOT NULL,
	`low` text NOT NULL,
	`close` text NOT NULL,
	`base_volume` text NOT NULL,
	`quote_volume` text NOT NULL,
	`trade_count` integer NOT NULL,
	`received_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`symbol`, `interval`, `open_time`),
	CONSTRAINT "historical_candles_symbol" CHECK("historical_candles"."symbol" IN ('BTCUSDT','ETHUSDT')),
	CONSTRAINT "historical_candles_interval" CHECK("historical_candles"."interval" IN ('4h','1d','1w')),
	CONSTRAINT "historical_candles_open_time" CHECK("historical_candles"."open_time" >= 0),
	CONSTRAINT "historical_candles_trade_count" CHECK("historical_candles"."trade_count" >= 0),
	CONSTRAINT "historical_candles_bounds" CHECK(("historical_candles"."interval" = '4h' AND "historical_candles"."open_time" % 14400000 = 0 AND "historical_candles"."close_time" = "historical_candles"."open_time" + 14399999) OR ("historical_candles"."interval" = '1d' AND "historical_candles"."open_time" % 86400000 = 0 AND "historical_candles"."close_time" = "historical_candles"."open_time" + 86399999) OR ("historical_candles"."interval" = '1w' AND ("historical_candles"."open_time" + 259200000) % 604800000 = 0 AND "historical_candles"."close_time" = "historical_candles"."open_time" + 604799999)),
	CONSTRAINT "historical_candles_decimal_text" CHECK(length("historical_candles"."open") BETWEEN 1 AND 64 AND length("historical_candles"."high") BETWEEN 1 AND 64 AND length("historical_candles"."low") BETWEEN 1 AND 64 AND length("historical_candles"."close") BETWEEN 1 AND 64 AND length("historical_candles"."base_volume") BETWEEN 1 AND 64 AND length("historical_candles"."quote_volume") BETWEEN 1 AND 64),
	CONSTRAINT "historical_candles_numeric_bounds" CHECK(CAST("historical_candles"."open" AS NUMERIC) > 0 AND CAST("historical_candles"."high" AS NUMERIC) > 0 AND CAST("historical_candles"."low" AS NUMERIC) > 0 AND CAST("historical_candles"."close" AS NUMERIC) > 0 AND CAST("historical_candles"."base_volume" AS NUMERIC) >= 0 AND CAST("historical_candles"."quote_volume" AS NUMERIC) >= 0 AND CAST("historical_candles"."low" AS NUMERIC) <= CAST("historical_candles"."open" AS NUMERIC) AND CAST("historical_candles"."low" AS NUMERIC) <= CAST("historical_candles"."close" AS NUMERIC) AND CAST("historical_candles"."open" AS NUMERIC) <= CAST("historical_candles"."high" AS NUMERIC) AND CAST("historical_candles"."close" AS NUMERIC) <= CAST("historical_candles"."high" AS NUMERIC))
);
--> statement-breakpoint
CREATE INDEX `historical_candles_symbol_interval_open_idx` ON `historical_candles` (`symbol`,`interval`,`open_time`);