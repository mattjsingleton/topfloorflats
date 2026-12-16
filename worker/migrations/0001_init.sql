-- Agents we crawl. One row per branch website.
CREATE TABLE agents (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL,
  base_url      TEXT NOT NULL UNIQUE,
  search_url    TEXT,                 -- sales listings index page, discovered or set by hand
  platform      TEXT,                 -- fingerprinted CRM/template key, e.g. "reapit", "alto", "custom:blackandblanc.co.uk"
  spec_id       INTEGER REFERENCES specs(id),
  status        TEXT NOT NULL DEFAULT 'new',   -- new | learning | active | broken | opted_out | blocked
  last_error    TEXT,
  last_crawled  TEXT,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Extraction specs, written by the LLM and run by our fixed interpreter.
CREATE TABLE specs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  platform      TEXT NOT NULL,
  version       INTEGER NOT NULL DEFAULT 1,
  json          TEXT NOT NULL,
  validated_at  TEXT,
  failures      INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX specs_platform ON specs(platform, version);

CREATE TABLE listings (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  agent_id        INTEGER NOT NULL REFERENCES agents(id),
  url             TEXT NOT NULL UNIQUE,
  content_hash    TEXT,
  title           TEXT,
  price           INTEGER,
  address         TEXT,
  postcode        TEXT,
  bedrooms        INTEGER,
  is_flat         INTEGER,             -- 1 / 0 / NULL unknown
  description     TEXT,
  floorplan_url   TEXT,
  image_url       TEXT,                -- first photo, linked not hosted
  -- classification
  floor_label     TEXT,                -- ground | first | second | third | fourth | fifth_plus | not_stated
  top_prob        REAL,                -- combined probability of top floor
  top_prob_clef   REAL,
  stated_top_prob REAL,
  epc_top         INTEGER,             -- 1 / 0 / NULL (from EPC register)
  epc_floor       TEXT,
  classified_at   TEXT,
  first_seen      TEXT NOT NULL DEFAULT (datetime('now')),
  last_seen       TEXT NOT NULL DEFAULT (datetime('now')),
  removed_at      TEXT
);
CREATE INDEX listings_top ON listings(removed_at, top_prob);
CREATE INDEX listings_agent ON listings(agent_id);
