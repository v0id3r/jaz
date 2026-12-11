package memorydream

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"time"

	"github.com/gluonfield/jaz/backend/internal/sourcequeue"
)

func writeSources(file string, sources []sourcequeue.Source) error {
	paths := make([]string, 0, len(sources))
	for _, source := range sources {
		paths = append(paths, source.Path)
	}
	data, err := json.MarshalIndent(paths, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(file, data, 0o600)
}

func readReceipt(file string, sources []sourcequeue.Source) ([]sourcequeue.Source, []sourcequeue.Source, error) {
	data, err := os.ReadFile(file)
	if err != nil {
		return nil, nil, fmt.Errorf("read processed-source receipt: %w", err)
	}
	var paths []string
	if err := json.Unmarshal(data, &paths); err != nil || paths == nil {
		return nil, nil, fmt.Errorf("processed-source receipt must be a JSON array of paths")
	}
	reserved := make(map[string]sourcequeue.Source, len(sources))
	for _, source := range sources {
		reserved[source.Path] = source
	}
	completed := make([]sourcequeue.Source, 0, len(paths))
	for _, path := range paths {
		source, ok := reserved[path]
		if !ok {
			return nil, nil, fmt.Errorf("processed-source receipt contains unreserved or duplicate path %q", path)
		}
		completed = append(completed, source)
		delete(reserved, path)
	}
	var pending []sourcequeue.Source
	for _, source := range sources {
		if _, ok := reserved[source.Path]; ok {
			pending = append(pending, source)
		}
	}
	return completed, pending, nil
}

// queueChangedDaily queues daily pages modified after the cursor, the start of
// the last completed run; the receipt then carries unread pages forward.
func queueChangedDaily(ctx context.Context, queue *sourcequeue.Queue, root, cursor string) error {
	var since time.Time
	data, err := os.ReadFile(cursor)
	if err == nil {
		if since, err = time.Parse(time.RFC3339Nano, string(data)); err != nil {
			return fmt.Errorf("read daily cursor: %w", err)
		}
	} else if !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	pages, _ := filepath.Glob(filepath.Join(root, "daily", "*.md"))
	for _, page := range pages {
		info, err := os.Stat(page)
		if err != nil {
			return err
		}
		if !info.ModTime().After(since) {
			continue
		}
		if err := queue.MarkPendingSource(ctx, sourcequeue.Source{Path: "daily/" + filepath.Base(page), PendingAt: info.ModTime()}); err != nil {
			return err
		}
	}
	return nil
}
