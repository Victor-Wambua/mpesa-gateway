-- Each state transition writes a fresh random token. The rows that belong to a transition
-- (events, journal lines, webhook deliveries) are guarded on that token, so a writer that
-- lost the optimistic-lock race cannot attach its rows to the winner's version.
ALTER TABLE payments ADD COLUMN transition_id TEXT;
