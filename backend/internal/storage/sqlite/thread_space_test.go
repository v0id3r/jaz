package sqlite

import (
	"io/fs"
	"testing"

	"github.com/gluonfield/jaz/backend/internal/storage"
	"github.com/pressly/goose/v3"
)

func threadTree(t *testing.T, store *Store) map[string]string {
	t.Helper()
	ids := map[string]string{}
	create := func(name, parent string) {
		session, err := store.CreateSession(storage.CreateSession{Slug: name, ParentID: ids[parent]})
		if err != nil {
			t.Fatal(err)
		}
		ids[name] = session.ID
	}
	create("root", "")
	if err := store.SetThreadSpace(ids["root"], "prj_a"); err != nil {
		t.Fatal(err)
	}
	create("child", "root")
	create("grandchild", "child")
	create("elsewhere", "root")
	if err := store.SetThreadSpace(ids["elsewhere"], "prj_b"); err != nil {
		t.Fatal(err)
	}
	create("under-elsewhere", "elsewhere")
	return ids
}

func assertSpaces(t *testing.T, store *Store, ids map[string]string, want map[string]string) {
	t.Helper()
	for name, space := range want {
		session, err := store.LoadSession(ids[name])
		if err != nil || session.SpaceID != space {
			t.Fatalf("%s project = %q, %v; want %q", name, session.SpaceID, err, space)
		}
	}
}

// A thread starts in its parent's project, and moving a thread to another
// project takes along the descendants that shared its project.
func TestThreadProjectFollowsItsParent(t *testing.T) {
	store, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	ids := threadTree(t, store)
	assertSpaces(t, store, ids, map[string]string{"root": "prj_a", "child": "prj_a", "grandchild": "prj_a", "elsewhere": "prj_b", "under-elsewhere": "prj_b"})

	moved := "prj_c"
	if _, err := store.PatchThread(ids["root"], nil, &moved); err != nil {
		t.Fatal(err)
	}
	assertSpaces(t, store, ids, map[string]string{"root": "prj_c", "child": "prj_c", "grandchild": "prj_c", "elsewhere": "prj_b", "under-elsewhere": "prj_b"})

	if err := store.SetThreadSpace(ids["child"], ""); err != nil {
		t.Fatal(err)
	}
	assertSpaces(t, store, ids, map[string]string{"root": "prj_c", "child": "", "grandchild": "", "elsewhere": "prj_b"})
}

// Children created before they inherited a project take their nearest
// ancestor's project on upgrade.
func TestThreadSpaceInheritanceMigrationFilesExistingChildren(t *testing.T) {
	root := t.TempDir()
	store, err := New(root)
	if err != nil {
		t.Fatal(err)
	}
	ids := threadTree(t, store)
	migrations, err := fs.Sub(sqliteMigrations, "migrations")
	if err != nil {
		t.Fatal(err)
	}
	provider, err := goose.NewProvider(goose.DialectSQLite3, store.db, migrations, goose.WithDisableGlobalRegistry(true))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := provider.DownTo(t.Context(), 127); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"child", "grandchild", "under-elsewhere"} {
		if _, err := store.db.Exec("UPDATE threads SET space_id = NULL WHERE id = ?", ids[name]); err != nil {
			t.Fatal(err)
		}
	}
	if err := store.Close(); err != nil {
		t.Fatal(err)
	}
	store, err = New(root)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	assertSpaces(t, store, ids, map[string]string{"root": "prj_a", "child": "prj_a", "grandchild": "prj_a", "elsewhere": "prj_b", "under-elsewhere": "prj_b"})
}
