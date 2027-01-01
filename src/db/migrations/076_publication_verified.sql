-- S02-F05: an explicit-link match is recorded as 'verified', apart from a
-- same-title 'confirmed' one. This only widens the allowed values; no row
-- changes.
ALTER TABLE publication_matches DROP CONSTRAINT IF EXISTS publication_matches_confidence_check;
ALTER TABLE publication_matches ADD CONSTRAINT publication_matches_confidence_check
  CHECK (confidence IN ('verified', 'confirmed', 'probable', 'ambiguous', 'unmatched', 'manual'));
