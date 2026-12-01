package main

import (
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

// The hide writes take a set of names rather than one, because the pane menu
// hides a marked selection in one call. These cases are that shape's rules: the
// whole set lands in one write, a name already listed is not listed twice, a name
// the format cannot spell is refused while the rest go in, and a removal drops
// only the lines that spell the names it was given.
func TestHiddenNames(t *testing.T) {
	t.Run("adds the whole set in one write", func(t *testing.T) {
		dir := t.TempDir()
		out, err := addHiddenNames(dir, []string{"b", "a", "c"})
		if err != nil {
			t.Fatalf("add: %v", err)
		}
		if want := filepath.Join(dir, hideMarker); out.File != want {
			t.Errorf("file: got %q, want %q", out.File, want)
		}
		if len(out.Refused) != 0 {
			t.Errorf("refused: got %q, want none", out.Refused)
		}
		if got, want := readHiddenNames(out.File), []string{"b", "a", "c"}; !reflect.DeepEqual(got, want) {
			t.Errorf("listed: got %q, want %q", got, want)
		}
	})

	t.Run("a listed name is not added twice", func(t *testing.T) {
		dir := t.TempDir()
		if _, err := addHiddenNames(dir, []string{"a"}); err != nil {
			t.Fatalf("first add: %v", err)
		}
		out, err := addHiddenNames(dir, []string{"a", "b", "b"})
		if err != nil {
			t.Fatalf("second add: %v", err)
		}
		if got, want := readHiddenNames(out.File), []string{"a", "b"}; !reflect.DeepEqual(got, want) {
			t.Errorf("listed: got %q, want %q", got, want)
		}
	})

	t.Run("an unspellable name is refused and the rest are written", func(t *testing.T) {
		dir := t.TempDir()
		out, err := addHiddenNames(dir, []string{"ok", "", "two\nlines"})
		if err != nil {
			t.Fatalf("add: %v", err)
		}
		if got, want := out.Refused, []string{"", "two\nlines"}; !reflect.DeepEqual(got, want) {
			t.Errorf("refused: got %q, want %q", got, want)
		}
		if got, want := readHiddenNames(out.File), []string{"ok"}; !reflect.DeepEqual(got, want) {
			t.Errorf("listed: got %q, want %q", got, want)
		}
	})

	t.Run("a file without a trailing newline still takes the set apart", func(t *testing.T) {
		dir := t.TempDir()
		file := filepath.Join(dir, hideMarker)
		if err := os.WriteFile(file, []byte("hand-written"), 0o644); err != nil {
			t.Fatalf("seed: %v", err)
		}
		if _, err := addHiddenNames(dir, []string{"a", "b"}); err != nil {
			t.Fatalf("add: %v", err)
		}
		if got, want := readHiddenNames(file), []string{"hand-written", "a", "b"}; !reflect.DeepEqual(got, want) {
			t.Errorf("listed: got %q, want %q", got, want)
		}
	})

	t.Run("removes only the lines that spell its names", func(t *testing.T) {
		dir := t.TempDir()
		file := filepath.Join(dir, hideMarker)
		// The seed is what a hand-written list may hold: a blank line, a comment
		// and a name nothing reads. A removal is about its names, not tidying up.
		seed := "# keep me\na\n\nb\nc\n"
		if err := os.WriteFile(file, []byte(seed), 0o644); err != nil {
			t.Fatalf("seed: %v", err)
		}
		out, err := removeHiddenNames(dir, []string{"a", "c", "not-listed"})
		if err != nil {
			t.Fatalf("remove: %v", err)
		}
		if len(out.Refused) != 0 {
			t.Errorf("refused: got %q, want none", out.Refused)
		}
		got, err := os.ReadFile(file)
		if err != nil {
			t.Fatalf("read: %v", err)
		}
		if want := "# keep me\n\nb\n"; string(got) != want {
			t.Errorf("file: got %q, want %q", got, want)
		}
	})

	t.Run("a removal never creates the file", func(t *testing.T) {
		dir := t.TempDir()
		out, err := removeHiddenNames(dir, []string{"a"})
		if err != nil {
			t.Fatalf("remove: %v", err)
		}
		if _, err := os.Stat(out.File); !os.IsNotExist(err) {
			t.Errorf("file exists after a remove: %v", err)
		}
	})

	t.Run("an empty request is refused", func(t *testing.T) {
		if _, err := addHiddenNames(t.TempDir(), nil); err == nil {
			t.Error("add with no names: got no error")
		}
		if _, err := removeHiddenNames(t.TempDir(), nil); err == nil {
			t.Error("remove with no names: got no error")
		}
	})
}
