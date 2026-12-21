-- Which app a sign-in comes from (appOf in src/mcp.js): claude, grokbot or other. A token from before this has none,
-- and counts as other.
ALTER TABLE mcp_tokens ADD COLUMN app TEXT;

-- The app of the sign-in that updated the tile last, and the page a click on the tile opens: a claude.ai chat page or a
-- Grok Bot thread link, as JSON like the other fields.
ALTER TABLE mcp_tiles ADD COLUMN app TEXT;
ALTER TABLE mcp_tiles ADD COLUMN url TEXT;
