PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_candles` (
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
	CONSTRAINT "candles_symbol" CHECK("symbol" IN ('BTCUSDT','ETHUSDT')),
	CONSTRAINT "candles_minute" CHECK(typeof("open_time") = 'integer' AND typeof("close_time") = 'integer' AND "open_time" >= 0 AND "open_time" % 60000 = 0 AND "close_time" = "open_time" + 59999),
	CONSTRAINT "candles_integer_storage" CHECK(typeof("trade_count") = 'integer' AND typeof("is_closed") = 'integer' AND ("upstream_event_time" IS NULL OR typeof("upstream_event_time") = 'integer') AND typeof("received_at") = 'integer' AND typeof("committed_at") = 'integer' AND typeof("created_at") = 'integer' AND typeof("updated_at") = 'integer'),
	CONSTRAINT "candles_trade_count" CHECK("trade_count" >= 0),
	CONSTRAINT "candles_closed" CHECK("is_closed" IN (0,1)),
	CONSTRAINT "candles_source" CHECK("source" IN ('REST','WS')),
	CONSTRAINT "candles_decimal_text" CHECK(length("open") BETWEEN 1 AND 64 AND length("high") BETWEEN 1 AND 64 AND length("low") BETWEEN 1 AND 64 AND length("close") BETWEEN 1 AND 64 AND length("base_volume") BETWEEN 1 AND 64 AND length("quote_volume") BETWEEN 1 AND 64 AND "open" NOT GLOB '*[^0-9.]*' AND "high" NOT GLOB '*[^0-9.]*' AND "low" NOT GLOB '*[^0-9.]*' AND "close" NOT GLOB '*[^0-9.]*' AND "base_volume" NOT GLOB '*[^0-9.]*' AND "quote_volume" NOT GLOB '*[^0-9.]*' AND "open" NOT GLOB '*.*.*' AND "high" NOT GLOB '*.*.*' AND "low" NOT GLOB '*.*.*' AND "close" NOT GLOB '*.*.*' AND "base_volume" NOT GLOB '*.*.*' AND "quote_volume" NOT GLOB '*.*.*' AND substr("open",1,1) <> '.' AND substr("high",1,1) <> '.' AND substr("low",1,1) <> '.' AND substr("close",1,1) <> '.' AND substr("base_volume",1,1) <> '.' AND substr("quote_volume",1,1) <> '.' AND substr("open",-1,1) <> '.' AND substr("high",-1,1) <> '.' AND substr("low",-1,1) <> '.' AND substr("close",-1,1) <> '.' AND substr("base_volume",-1,1) <> '.' AND substr("quote_volume",-1,1) <> '.' AND (substr("open",1,1) <> '0' OR length("open") = 1 OR substr("open",2,1) = '.') AND (substr("high",1,1) <> '0' OR length("high") = 1 OR substr("high",2,1) = '.') AND (substr("low",1,1) <> '0' OR length("low") = 1 OR substr("low",2,1) = '.') AND (substr("close",1,1) <> '0' OR length("close") = 1 OR substr("close",2,1) = '.') AND (substr("base_volume",1,1) <> '0' OR length("base_volume") = 1 OR substr("base_volume",2,1) = '.') AND (substr("quote_volume",1,1) <> '0' OR length("quote_volume") = 1 OR substr("quote_volume",2,1) = '.')),
	CONSTRAINT "candles_numeric_bounds" CHECK(CAST("open" AS NUMERIC) > 0 AND CAST("high" AS NUMERIC) > 0 AND CAST("low" AS NUMERIC) > 0 AND CAST("close" AS NUMERIC) > 0 AND CAST("base_volume" AS NUMERIC) >= 0 AND CAST("quote_volume" AS NUMERIC) >= 0 AND CAST("low" AS NUMERIC) <= CAST("open" AS NUMERIC) AND CAST("low" AS NUMERIC) <= CAST("close" AS NUMERIC) AND CAST("open" AS NUMERIC) <= CAST("high" AS NUMERIC) AND CAST("close" AS NUMERIC) <= CAST("high" AS NUMERIC))
);
--> statement-breakpoint
INSERT INTO `__new_candles`("symbol", "open_time", "close_time", "open", "high", "low", "close", "base_volume", "quote_volume", "trade_count", "is_closed", "source", "upstream_event_time", "received_at", "committed_at", "created_at", "updated_at") SELECT "symbol", "open_time", "close_time", "open", "high", "low", "close", "base_volume", "quote_volume", "trade_count", "is_closed", "source", "upstream_event_time", "received_at", "committed_at", "created_at", "updated_at" FROM `candles`;--> statement-breakpoint
DROP TABLE `candles`;--> statement-breakpoint
ALTER TABLE `__new_candles` RENAME TO `candles`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `candles_symbol_closed_open_idx` ON `candles` (`symbol`,`is_closed`,`open_time`);--> statement-breakpoint
CREATE TABLE `__new_historical_candles` (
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
	CONSTRAINT "historical_candles_symbol" CHECK("symbol" IN ('BTCUSDT','ETHUSDT')),
	CONSTRAINT "historical_candles_interval" CHECK("interval" IN ('4h','1d','1w')),
	CONSTRAINT "historical_candles_open_time" CHECK(typeof("open_time") = 'integer' AND typeof("close_time") = 'integer' AND "open_time" >= 0),
	CONSTRAINT "historical_candles_integer_storage" CHECK(typeof("trade_count") = 'integer' AND typeof("received_at") = 'integer' AND typeof("created_at") = 'integer' AND typeof("updated_at") = 'integer'),
	CONSTRAINT "historical_candles_trade_count" CHECK("trade_count" >= 0),
	CONSTRAINT "historical_candles_bounds" CHECK(("interval" = '4h' AND "open_time" % 14400000 = 0 AND "close_time" = "open_time" + 14399999) OR ("interval" = '1d' AND "open_time" % 86400000 = 0 AND "close_time" = "open_time" + 86399999) OR ("interval" = '1w' AND ("open_time" + 259200000) % 604800000 = 0 AND "close_time" = "open_time" + 604799999)),
	CONSTRAINT "historical_candles_decimal_text" CHECK(length("open") BETWEEN 1 AND 64 AND ("open" = '0' OR "open" GLOB '0.*' OR "open" GLOB '[1-9]*') AND "open" NOT GLOB '*[^0-9.]*' AND "open" NOT GLOB '*.*.*' AND "open" NOT GLOB '*.' AND length("high") BETWEEN 1 AND 64 AND ("high" = '0' OR "high" GLOB '0.*' OR "high" GLOB '[1-9]*') AND "high" NOT GLOB '*[^0-9.]*' AND "high" NOT GLOB '*.*.*' AND "high" NOT GLOB '*.' AND length("low") BETWEEN 1 AND 64 AND ("low" = '0' OR "low" GLOB '0.*' OR "low" GLOB '[1-9]*') AND "low" NOT GLOB '*[^0-9.]*' AND "low" NOT GLOB '*.*.*' AND "low" NOT GLOB '*.' AND length("close") BETWEEN 1 AND 64 AND ("close" = '0' OR "close" GLOB '0.*' OR "close" GLOB '[1-9]*') AND "close" NOT GLOB '*[^0-9.]*' AND "close" NOT GLOB '*.*.*' AND "close" NOT GLOB '*.' AND length("base_volume") BETWEEN 1 AND 64 AND ("base_volume" = '0' OR "base_volume" GLOB '0.*' OR "base_volume" GLOB '[1-9]*') AND "base_volume" NOT GLOB '*[^0-9.]*' AND "base_volume" NOT GLOB '*.*.*' AND "base_volume" NOT GLOB '*.' AND length("quote_volume") BETWEEN 1 AND 64 AND ("quote_volume" = '0' OR "quote_volume" GLOB '0.*' OR "quote_volume" GLOB '[1-9]*') AND "quote_volume" NOT GLOB '*[^0-9.]*' AND "quote_volume" NOT GLOB '*.*.*' AND "quote_volume" NOT GLOB '*.'),
	CONSTRAINT "historical_candles_numeric_bounds" CHECK(CAST("open" AS NUMERIC) > 0 AND CAST("high" AS NUMERIC) > 0 AND CAST("low" AS NUMERIC) > 0 AND CAST("close" AS NUMERIC) > 0 AND CAST("base_volume" AS NUMERIC) >= 0 AND CAST("quote_volume" AS NUMERIC) >= 0 AND CAST("low" AS NUMERIC) <= CAST("open" AS NUMERIC) AND CAST("low" AS NUMERIC) <= CAST("close" AS NUMERIC) AND CAST("open" AS NUMERIC) <= CAST("high" AS NUMERIC) AND CAST("close" AS NUMERIC) <= CAST("high" AS NUMERIC))
);
--> statement-breakpoint
INSERT INTO `__new_historical_candles`("symbol", "interval", "open_time", "close_time", "open", "high", "low", "close", "base_volume", "quote_volume", "trade_count", "received_at", "created_at", "updated_at") SELECT "symbol", "interval", "open_time", "close_time", "open", "high", "low", "close", "base_volume", "quote_volume", "trade_count", "received_at", "created_at", "updated_at" FROM `historical_candles`;--> statement-breakpoint
DROP TABLE `historical_candles`;--> statement-breakpoint
ALTER TABLE `__new_historical_candles` RENAME TO `historical_candles`;--> statement-breakpoint
CREATE INDEX `historical_candles_symbol_interval_open_idx` ON `historical_candles` (`symbol`,`interval`,`open_time`);