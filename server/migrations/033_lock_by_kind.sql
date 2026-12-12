-- Only a refused login (or a bank asking for a code) locks a source. Trouble on the bank's website makes the automatic sync
-- wait a day between tries instead, and locks only after 4 failures in a row.
ALTER TABLE source_state ADD COLUMN IF NOT EXISTS login_failures INT NOT NULL DEFAULT 0;  -- logins the bank refused in a row
ALTER TABLE source_state ADD COLUMN IF NOT EXISTS failed_at TIMESTAMPTZ;                  -- when the last attempt failed
-- Sources locked by the old rule (any 2 failures in a row) after website trouble: lift the lock, the new rule would not have set it.
UPDATE source_state SET locked = FALSE
 WHERE locked AND consecutive_failures < 4
   AND last_error !~ '^(OTP_REQUIRED|TWO_FACTOR_RETRIEVER_MISSING|INVALID_PASSWORD|CHANGE_PASSWORD|ACCOUNT_BLOCKED)'
   AND last_error !~ '^Wise .*HTTP 40[13]';
