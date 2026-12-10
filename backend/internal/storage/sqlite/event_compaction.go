package sqlite

import (
	"cmp"
	"context"
	"database/sql"
	"errors"
	"fmt"
	"reflect"
	"slices"
	"strconv"
	"sync"

	"github.com/gluonfield/jaz/backend/internal/sessionevents"
	"github.com/gluonfield/jaz/backend/internal/storage"
	"github.com/gluonfield/jaz/backend/internal/storage/sqlite/generated/eventdb"
	"github.com/gluonfield/jaz/backend/internal/storage/sqlite/generated/threaddb"
)

const (
	eventCompactionBatchOperations = 8
	eventCompactionBatchBytes      = 4 << 20
	eventCompactionPageRows        = 8
	eventCompactionPageBytes       = eventCompactionBatchBytes / 2
	eventCompactionTextBytes       = storage.MaxTextEventBytes
)

type SessionEventCompaction struct {
	ThreadID string
	Removed  int
	Complete bool
}

type sessionEventDelete struct {
	seq   int64
	bytes int
}

type sessionEventMutation struct {
	seq           int64
	key           string
	projectionKey string
	projectionOp  string
	snapshot      *sessionevents.Event
	snapshotBytes int
	latestSize    int
	deletes       []sessionEventDelete
}

type sessionEventCompactionPlan struct {
	id            string
	revision      int64
	afterSeq      int64
	annotator     sessionevents.Annotator
	mutations     []sessionEventMutation
	next          int
	pageAfterSeq  int64
	pageAnnotator sessionevents.Annotator
	pageEOF       bool
}

type eventCompactionPlanner struct {
	mu   sync.Mutex
	plan *sessionEventCompactionPlan
}

func (s *Store) SessionEventCompactionWake() <-chan struct{} {
	return s.compactionWake
}

func (s *Store) notifySessionEventCompaction() {
	select {
	case s.compactionWake <- struct{}{}:
	default:
	}
}

func (s *Store) CompactNextSessionEvents(ctx context.Context) (SessionEventCompaction, error) {
	s.eventPlanner.mu.Lock()
	defer s.eventPlanner.mu.Unlock()
	for {
		if s.eventPlanner.plan == nil {
			plan, err := s.loadSessionEventCompactionPlan(ctx)
			if err != nil {
				result := SessionEventCompaction{}
				if plan != nil {
					result.ThreadID = plan.id
				}
				return result, err
			}
			if plan == nil {
				return SessionEventCompaction{}, nil
			}
			s.eventPlanner.plan = plan
		}
		if s.eventPlanner.plan.mutations == nil {
			if err := s.prepareSessionEventCompactionPage(ctx, s.eventPlanner.plan); err != nil {
				id := s.eventPlanner.plan.id
				s.eventPlanner.plan = nil
				return SessionEventCompaction{ThreadID: id}, err
			}
		}
		result, current, err := s.applySessionEventCompactionPlan(ctx, s.eventPlanner.plan)
		if err != nil {
			return result, err
		}
		if current {
			if result.Complete {
				s.eventPlanner.plan = nil
			}
			return result, nil
		}
		s.eventPlanner.plan = nil
	}
}

func (s *Store) HasPendingSessionEventCompaction(ctx context.Context) (bool, error) {
	pending, err := eventdb.New(s.db).HasPendingSessionEventCompaction(ctx, storage.StatusRunning)
	return pending, err
}

func (s *Store) loadSessionEventCompactionPlan(ctx context.Context) (*sessionEventCompactionPlan, error) {
	q := eventdb.New(s.db)
	id, err := q.NextSessionEventCompaction(ctx, storage.StatusRunning)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	state, err := q.GetSessionEventCompactionState(ctx, id)
	if err != nil {
		return nil, err
	}
	return &sessionEventCompactionPlan{id: id, revision: state.EventRevision}, nil
}

func (s *Store) prepareSessionEventCompactionPage(ctx context.Context, plan *sessionEventCompactionPlan) error {
	annotator := plan.annotator.Clone()
	carried := annotator.OpenTextKey()
	var stored, events []sessionevents.Event
	var err error
	sizeBySeq := make(map[int64]int)
	coalesceKeyBySeq := make(map[int64]string)
	projectionKeyBySeq := make(map[int64]string)
	projectionOpBySeq := make(map[int64]string)
	pageBytes := 0
	plan.pageAfterSeq = plan.afterSeq
	for {
		rows, err := eventdb.New(s.db).ListSessionEventCompactionPage(ctx, eventdb.ListSessionEventCompactionPageParams{
			ThreadID:   plan.id,
			AfterSeq:   plan.pageAfterSeq,
			LimitCount: eventCompactionPageRows,
		})
		if err != nil {
			return err
		}
		plan.pageEOF = len(rows) < eventCompactionPageRows
		for _, row := range rows {
			rowBytes := sessionEventFieldSize(row.Content, row.Acp, row.Plan, row.Permission)
			if rowBytes > storage.MaxSessionEventBytes {
				sizeErr := fmt.Errorf("session event %d is %d bytes; limit is %d", row.Seq, rowBytes, storage.MaxSessionEventBytes)
				if skipErr := s.skipSessionEventCompaction(ctx, plan.id, plan.revision); skipErr != nil {
					return errors.Join(sizeErr, fmt.Errorf("mark session event compaction skipped: %w", skipErr))
				}
				return sizeErr
			}
			event, err := eventFromDBFields(row.ThreadID, row.Seq, row.ProjectionKey, row.ProjectionOp, row.Type, row.Content, row.Acp, row.Plan, row.Permission, row.CreatedAtMs)
			event.StreamSeq = row.StreamSeq
			if err != nil {
				decodeErr := fmt.Errorf("decode session events for compaction: %w", err)
				if skipErr := s.skipSessionEventCompaction(ctx, plan.id, plan.revision); skipErr != nil {
					return errors.Join(decodeErr, fmt.Errorf("mark session event compaction skipped: %w", skipErr))
				}
				return decodeErr
			}
			stored = append(stored, event)
			events = append(events, annotator.Annotate(event))
			sizeBySeq[event.Seq] = rowBytes
			coalesceKeyBySeq[event.Seq] = row.CoalesceKey
			projectionKeyBySeq[event.Seq] = row.ProjectionKey
			projectionOpBySeq[event.Seq] = row.ProjectionOp
			pageBytes += rowBytes
			plan.pageAfterSeq = row.Seq
		}
		// A page reads on to the end of an open text run, so the run folds into one row.
		if plan.pageEOF || annotator.OpenTextKey() == "" || pageBytes >= eventCompactionPageBytes {
			break
		}
	}
	byKey := make(map[string]int)
	for i, event := range events {
		if sessionevents.NeedsStorageCompaction(event) {
			continue
		}
		slim := sessionevents.SlimForStorage(event)
		semanticKey := sessionevents.StorageCoalesceKey(slim)
		storedKey := coalesceKeyBySeq[event.Seq]
		key := cmp.Or(semanticKey, storedKey)
		index, replaces := byKey[semanticKey]
		if !replaces && storedKey == key && reflect.DeepEqual(stored[i], slim) {
			continue
		}
		bytes, sizeErr := sessionEventStorageSize(slim)
		if sizeErr != nil {
			return sizeErr
		}
		mutation := sessionEventMutation{
			seq:           event.Seq,
			key:           key,
			snapshot:      &slim,
			snapshotBytes: bytes,
			latestSize:    sizeBySeq[event.Seq],
		}
		if replaces {
			previous := plan.mutations[index]
			mutation.deletes = append(previous.deletes, sessionEventDelete{seq: previous.seq, bytes: previous.latestSize})
			plan.mutations[index] = mutation
		} else {
			if semanticKey != "" {
				byKey[semanticKey] = len(plan.mutations)
			}
			plan.mutations = append(plan.mutations, mutation)
		}
	}
	segments := sessionevents.CompactTextSegments(events, eventCompactionTextBytes)
	runSegments := make(map[string]int)
	for _, segment := range segments {
		runSegments[segment.Event.ProjectionKey]++
	}
	open := annotator.OpenTextKey()
	for _, segment := range segments {
		if segment.Event.ProjectionKey == "" {
			continue
		}
		// A row folding its whole run replaces whatever a reader holds for it.
		whole := runSegments[segment.Event.ProjectionKey] == 1 && segment.Event.ProjectionKey != carried && (plan.pageEOF || segment.Event.ProjectionKey != open)
		if whole && (len(segment.DeleteSeqs) > 0 || projectionOpBySeq[segment.Event.Seq] == string(sessionevents.ProjectionReplace)) {
			segment.Event.ProjectionOp = sessionevents.ProjectionReplace
		}
		key := segment.Event.ProjectionKey + ":segment:" + strconv.FormatInt(segment.Event.Seq, 10)
		deletes := make([]sessionEventDelete, 0, len(segment.DeleteSeqs))
		for _, seq := range segment.DeleteSeqs {
			deletes = append(deletes, sessionEventDelete{seq: seq, bytes: sizeBySeq[seq]})
		}
		storedKey := coalesceKeyBySeq[segment.Event.Seq]
		if len(deletes) == 0 && storedKey == key && projectionKeyBySeq[segment.Event.Seq] == segment.Event.ProjectionKey && projectionOpBySeq[segment.Event.Seq] == string(segment.Event.ProjectionOp) {
			continue
		}
		mutation := sessionEventMutation{
			seq: segment.Event.Seq, key: key, projectionKey: segment.Event.ProjectionKey,
			projectionOp: string(segment.Event.ProjectionOp), latestSize: sizeBySeq[segment.Event.Seq], deletes: deletes,
		}
		if len(deletes) > 0 || sizeBySeq[segment.Event.Seq] <= eventCompactionTextBytes {
			snapshot := sessionevents.SlimForStorage(segment.Event)
			mutation.snapshot = &snapshot
			mutation.snapshotBytes, err = sessionEventStorageSize(snapshot)
			if err != nil {
				return err
			}
		}
		plan.mutations = append(plan.mutations, mutation)
	}
	plan.pageAnnotator = annotator
	return nil
}

func (s *Store) applySessionEventCompactionPlan(ctx context.Context, plan *sessionEventCompactionPlan) (SessionEventCompaction, bool, error) {
	if !s.writeMu.tryMaintenanceLock() {
		return SessionEventCompaction{ThreadID: plan.id}, true, nil
	}
	defer s.writeMu.Unlock()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return SessionEventCompaction{ThreadID: plan.id}, true, err
	}
	defer tx.Rollback()
	q := eventdb.New(tx)
	state, err := q.GetSessionEventCompactionState(ctx, plan.id)
	if err != nil {
		return SessionEventCompaction{ThreadID: plan.id}, true, err
	}
	if state.EventCompactionVersion != 0 || state.EventRevision != plan.revision || state.Status == storage.StatusRunning {
		return SessionEventCompaction{ThreadID: plan.id}, false, nil
	}

	next := plan.next
	removed := 0
	operations := 0
	bytes := 0
	for next < len(plan.mutations) && operations < eventCompactionBatchOperations {
		mutation := &plan.mutations[next]
		writeBytes := mutation.latestSize + mutation.snapshotBytes
		seqs := make([]int64, len(mutation.deletes))
		for i, item := range mutation.deletes {
			seqs[i] = item.seq
			writeBytes += item.bytes
		}
		stale := false
		if mutation.snapshot != nil && mutation.key != "" {
			previous, previousErr := q.GetSessionEventByCoalesceKey(ctx, eventdb.GetSessionEventByCoalesceKeyParams{
				ThreadID: plan.id, CoalesceKey: mutation.key,
			})
			if previousErr == nil {
				stale = previous.Seq > mutation.seq
				if previous.Seq < mutation.seq && !slices.Contains(seqs, previous.Seq) {
					seqs = append(seqs, previous.Seq)
					writeBytes += sessionEventFieldSize(previous.Content, previous.Acp, previous.Plan, previous.Permission)
				}
			} else if !errors.Is(previousErr, sql.ErrNoRows) {
				return SessionEventCompaction{ThreadID: plan.id}, true, previousErr
			}
		}
		if stale {
			seqs = append(seqs, mutation.seq)
		}
		if writeBytes > eventCompactionBatchBytes {
			skipped, skipErr := q.SkipSessionEventCompaction(ctx, eventdb.SkipSessionEventCompactionParams{
				ThreadID: plan.id, EventRevision: plan.revision, RunningStatus: storage.StatusRunning,
			})
			if skipErr != nil {
				return SessionEventCompaction{ThreadID: plan.id}, true, skipErr
			}
			if skipped == 0 {
				return SessionEventCompaction{ThreadID: plan.id}, false, nil
			}
			if err := tx.Commit(); err != nil {
				return SessionEventCompaction{ThreadID: plan.id}, true, err
			}
			return SessionEventCompaction{ThreadID: plan.id, Complete: true}, true, nil
		}
		if bytes+writeBytes > eventCompactionBatchBytes {
			break
		}
		if len(seqs) > 0 {
			err = q.DeleteSessionEvents(ctx, eventdb.DeleteSessionEventsParams{ThreadID: plan.id, Seqs: seqs})
		}
		switch {
		case err != nil || stale:
		case mutation.snapshot == nil:
			err = q.SetSessionEventProjection(ctx, eventdb.SetSessionEventProjectionParams{
				CoalesceKey:   mutation.key,
				ProjectionKey: mutation.projectionKey,
				ProjectionOp:  mutation.projectionOp,
				ThreadID:      plan.id,
				Seq:           mutation.seq,
			})
		default:
			err = updateSessionEvent(ctx, q, *mutation.snapshot, mutation.key)
		}
		if err != nil {
			return SessionEventCompaction{ThreadID: plan.id}, true, err
		}
		operations++
		bytes += writeBytes
		removed += len(seqs)
		next++
	}
	complete := false
	pageComplete := next == len(plan.mutations)
	if pageComplete && plan.pageEOF {
		completed, err := q.CompleteSessionEventCompaction(ctx, eventdb.CompleteSessionEventCompactionParams{
			ThreadID:      plan.id,
			EventRevision: plan.revision,
			RunningStatus: storage.StatusRunning,
		})
		if err != nil {
			return SessionEventCompaction{ThreadID: plan.id}, true, err
		}
		if completed == 0 {
			return SessionEventCompaction{ThreadID: plan.id}, false, nil
		}
		complete = true
	}
	if operations > 0 {
		if err := threaddb.New(tx).AdvanceTranscriptRevision(ctx, plan.id); err != nil {
			return SessionEventCompaction{ThreadID: plan.id}, true, err
		}
	}
	if err := tx.Commit(); err != nil {
		return SessionEventCompaction{ThreadID: plan.id}, true, err
	}
	if pageComplete {
		plan.afterSeq = plan.pageAfterSeq
		plan.annotator = plan.pageAnnotator
		plan.mutations = nil
		plan.next = 0
		plan.pageAfterSeq = 0
		plan.pageAnnotator = sessionevents.Annotator{}
		plan.pageEOF = false
	} else {
		plan.next = next
	}
	return SessionEventCompaction{ThreadID: plan.id, Removed: removed, Complete: complete}, true, nil
}

func (s *Store) skipSessionEventCompaction(ctx context.Context, id string, revision int64) error {
	if !s.writeMu.tryMaintenanceLock() {
		return nil
	}
	defer s.writeMu.Unlock()
	_, err := eventdb.New(s.db).SkipSessionEventCompaction(ctx, eventdb.SkipSessionEventCompactionParams{
		ThreadID:      id,
		EventRevision: revision,
		RunningStatus: storage.StatusRunning,
	})
	return err
}

func sessionEventFieldSize(content string, acp, plan, permission sql.NullString) int {
	size := len(content)
	if acp.Valid {
		size += len(acp.String)
	}
	if plan.Valid {
		size += len(plan.String)
	}
	if permission.Valid {
		size += len(permission.String)
	}
	return size
}

func sessionEventStorageSize(event sessionevents.Event) (int, error) {
	acp, err := marshalOptionalJSON(event.ACP)
	if err != nil {
		return 0, err
	}
	plan, err := marshalOptionalJSON(event.Plan)
	if err != nil {
		return 0, err
	}
	permission, err := marshalOptionalJSON(event.Permission)
	if err != nil {
		return 0, err
	}
	return sessionEventFieldSize(sessionevents.StoredPayload(event), acp, plan, permission), nil
}
