-- Failed logins lock a source; failures that certainly were not a login attempt make the automatic sync wait a day between
-- tries instead, and lock only after 4 in a row (server/src/connections.js has the rules).
ALTER TABLE source_state ADD COLUMN IF NOT EXISTS login_failures INT NOT NULL DEFAULT 0;  -- failed logins in a row
ALTER TABLE source_state ADD COLUMN IF NOT EXISTS failed_at TIMESTAMPTZ;                  -- when the last attempt failed
-- The old rule kept no kinds, so every earlier failure in a row counts as a failed login, except the last one when its error
-- certainly was not a login attempt: the password never reached the bank, the bank had accepted the login, or Wise failed
-- with anything but HTTP 401/403. GENERAL_ERROR, TIMEOUT, GENERIC and the like may be a refused login, so they count.
UPDATE source_state SET login_failures = GREATEST(consecutive_failures -
  CASE WHEN last_error ~ '^(NO_LOGIN|AFTER_LOGIN):'
         OR last_error ~ '^(A verification window is open|another scrape is running)'
         OR (last_error ~ '^Wise[ :]' AND last_error !~ '^Wise .*HTTP 40[13]') THEN 1 ELSE 0 END, 0);
-- Sources the old rule (any 2 failures in a row) locked that the new rule would not have: lift the lock, and wait a day before
-- the next automatic try. A lock whose last error may be a refused login stays until it is unlocked by hand.
UPDATE source_state SET locked = FALSE, failed_at = now()
 WHERE locked AND consecutive_failures < 4
   AND login_failures < CASE WHEN source ~ '^wise(~|$)' THEN 3 ELSE 2 END
   AND (last_error ~ '^(NO_LOGIN|AFTER_LOGIN):'
        OR last_error ~ '^(A verification window is open|another scrape is running)'
        OR (last_error ~ '^Wise[ :]' AND last_error !~ '^Wise .*HTTP 40[13]'));
