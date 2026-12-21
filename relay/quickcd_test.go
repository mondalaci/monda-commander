package main

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

// The list lives on the host for the user the relay runs as, so each host/user
// has its own file and the order the user put the folders in is what comes back.
func TestQuickCdStore(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", t.TempDir())

	t.Run("an absent file is an empty list", func(t *testing.T) {
		got, err := readQuickCd()
		if err != nil {
			t.Fatalf("read: %v", err)
		}
		if len(got) != 0 {
			t.Errorf("directories: got %q, want none", got)
		}
		if want := filepath.Join(quickCdConfigHome(), "monda", "quick-cd.json"); quickCdPath() != want {
			t.Errorf("path: got %q, want %q", quickCdPath(), want)
		}
	})

	t.Run("writes and reads the list in order", func(t *testing.T) {
		want := []string{"/srv/app", "/home/laci/projects", "/var/log"}
		if err := writeQuickCd(want); err != nil {
			t.Fatalf("write: %v", err)
		}
		got, err := readQuickCd()
		if err != nil {
			t.Fatalf("read: %v", err)
		}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("directories: got %q, want %q", got, want)
		}
	})

	t.Run("empty entries are dropped", func(t *testing.T) {
		if err := writeQuickCd([]string{"/a", "", "/b"}); err != nil {
			t.Fatalf("write: %v", err)
		}
		got, err := readQuickCd()
		if err != nil {
			t.Fatalf("read: %v", err)
		}
		if want := []string{"/a", "/b"}; !reflect.DeepEqual(got, want) {
			t.Errorf("directories: got %q, want %q", got, want)
		}
	})

	t.Run("a mangled file reads as empty", func(t *testing.T) {
		if err := os.MkdirAll(filepath.Dir(quickCdPath()), 0o700); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
		if err := os.WriteFile(quickCdPath(), []byte("not json"), 0o600); err != nil {
			t.Fatalf("seed: %v", err)
		}
		got, err := readQuickCd()
		if err != nil {
			t.Fatalf("read: %v", err)
		}
		if len(got) != 0 {
			t.Errorf("directories: got %q, want none", got)
		}
	})

	t.Run("a rewrite replaces the old list whole", func(t *testing.T) {
		if err := writeQuickCd([]string{"/old"}); err != nil {
			t.Fatalf("seed: %v", err)
		}
		if err := writeQuickCd([]string{"/new"}); err != nil {
			t.Fatalf("write: %v", err)
		}
		got, err := readQuickCd()
		if err != nil {
			t.Fatalf("read: %v", err)
		}
		if want := []string{"/new"}; !reflect.DeepEqual(got, want) {
			t.Errorf("directories: got %q, want %q", got, want)
		}
		entries, err := os.ReadDir(filepath.Dir(quickCdPath()))
		if err != nil {
			t.Fatalf("readdir: %v", err)
		}
		for _, entry := range entries {
			if entry.Name() != "quick-cd.json" {
				t.Errorf("leftover file after write: %q", entry.Name())
			}
		}
	})
}
