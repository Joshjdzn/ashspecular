-- Explicit access scope (S02-F03): channels NULL = all channels, an array =
-- exactly those (empty = none). Until now the board treated an empty array as
-- "all" ("none ticked = all" on the form), so existing empty arrays are kept
-- meaning what they meant: they become NULL (all). Departments (categories)
-- add their channels to the scope.
ALTER TABLE accounts ADD COLUMN IF NOT EXISTS departments TEXT[];
ALTER TABLE invitations ADD COLUMN IF NOT EXISTS departments TEXT[];
UPDATE accounts SET channels = NULL WHERE channels = '{}';
UPDATE invitations SET channels = NULL WHERE channels = '{}';
