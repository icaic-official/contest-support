-- Allow deleting an entrant's sign-in account in the same transaction that removes its entrant.
-- Ad hoc account deletes still fail while the entrant exists, and staff or site accounts still
-- require an event deletion in step 'rows'.
DROP TRIGGER accounts_delete_guard;
CREATE TRIGGER accounts_delete_guard BEFORE DELETE ON accounts
WHEN OLD.event_id IS NULL
  OR (
    NOT EXISTS (SELECT 1 FROM event_deletions WHERE event_id = OLD.event_id AND step = 'rows')
    AND (OLD.entrant_id IS NULL OR EXISTS (SELECT 1 FROM entrants WHERE id = OLD.entrant_id))
  )
BEGIN
  SELECT RAISE(ABORT, 'An account is deleted only through the deletion of its event');
END;
