-- +goose Up
-- A coalesced event updates its row in place; moving its history entry to the
-- head gives the update a canonical seq that resuming streams replay. An
-- explicit rewrite keeps its place and advances the transcript revision instead.
-- +goose StatementBegin
CREATE TRIGGER thread_history_event_update AFTER UPDATE OF stream_seq ON session_events
WHEN new.stream_seq != old.stream_seq AND new.coalesce_key != ''
BEGIN
  DELETE FROM thread_history WHERE thread_id = new.thread_id AND is_message = 0 AND source_seq = new.seq;
  INSERT INTO thread_history(thread_id, is_message, source_seq) VALUES (new.thread_id, 0, new.seq);
  INSERT INTO thread_history_heads(thread_id, seq) VALUES (new.thread_id, last_insert_rowid())
  ON CONFLICT(thread_id) DO UPDATE SET seq = excluded.seq;
END;
-- +goose StatementEnd

-- +goose Down
DROP TRIGGER thread_history_event_update;
