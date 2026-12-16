-- The listing's own status text ("For Sale", "Sold STC", ...) and whether that means it's on the market.
-- Sitemaps keep sold listings for months; off-market ones are re-checked weekly instead of daily.
ALTER TABLE listings ADD COLUMN status TEXT;
ALTER TABLE listings ADD COLUMN for_sale INTEGER;
