package main

// The cross-target copy's primitives. A copy between two hosts is the app asking
// one relay for chunks and the other for writes, so what has to be true here is
// small and exact: a chunk read at an offset and written at the same offset is
// the same bytes, a short answer is the end, a file's mode survives, and a link
// is recreated as the link it is.

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
)

func TestStatFollowsSymlink(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "target.txt")
	if err := os.WriteFile(target, []byte("hello"), 0o444); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "link")
	if err := os.Symlink(target, link); err != nil {
		// Creating a link needs a privilege Windows does not always grant; the
		// question the test asks is POSIX behaviour anyway.
		t.Skipf("cannot make a symlink here: %v", err)
	}

	linkInfo, err := statPath(link, false)
	if err != nil {
		t.Fatal(err)
	}
	if linkInfo.Kind != "symlink" {
		t.Fatalf("lstat: got kind %q, want symlink", linkInfo.Kind)
	}

	targetInfo, err := statPath(link, true)
	if err != nil {
		t.Fatal(err)
	}
	if targetInfo.Kind != "file" || targetInfo.Size != 5 {
		t.Fatalf("stat: got kind %q size %d, want file 5", targetInfo.Kind, targetInfo.Size)
	}
}

func TestChunkRoundTrip(t *testing.T) {
	dir := t.TempDir()
	source := filepath.Join(dir, "source.bin")
	payload := make([]byte, 100)
	for i := range payload {
		payload[i] = byte(i)
	}
	if err := os.WriteFile(source, payload, 0o640); err != nil {
		t.Fatal(err)
	}

	info, err := statPath(source, false)
	if err != nil {
		t.Fatal(err)
	}
	if info.Kind != "file" || info.Size != int64(len(payload)) {
		t.Fatalf("stat: got kind %q size %d", info.Kind, info.Size)
	}

	target := filepath.Join(dir, "target.bin")
	var written int64
	for {
		chunk, readErr := readChunk(source, written, 32)
		if readErr != nil {
			t.Fatal(readErr)
		}
		at, writeErr := writeChunk(target, written, chunk, info.Mode, written == 0)
		if writeErr != nil {
			t.Fatal(writeErr)
		}
		written = at
		if len(chunk) < 32 {
			break
		}
	}

	copied, err := os.ReadFile(target)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(copied, payload) {
		t.Fatalf("copied bytes differ: got %d, want %d", len(copied), len(payload))
	}

	if _, err := chmodPath(target, info.Mode&0o7777); err != nil {
		t.Fatal(err)
	}
	stat, err := os.Stat(target)
	if err != nil {
		t.Fatal(err)
	}
	if stat.Mode().Perm() != 0o640 {
		t.Fatalf("mode: got %o, want 640", stat.Mode().Perm())
	}
}

func TestEmptyFileIsStillCreated(t *testing.T) {
	dir := t.TempDir()
	source := filepath.Join(dir, "empty")
	if err := os.WriteFile(source, nil, 0o644); err != nil {
		t.Fatal(err)
	}
	chunk, err := readChunk(source, 0, 32)
	if err != nil {
		t.Fatal(err)
	}
	if len(chunk) != 0 {
		t.Fatalf("expected no bytes, got %d", len(chunk))
	}
	target := filepath.Join(dir, "copy")
	if _, err := writeChunk(target, 0, chunk, 0o644, true); err != nil {
		t.Fatal(err)
	}
	stat, err := os.Stat(target)
	if err != nil {
		t.Fatalf("the copy was not created: %v", err)
	}
	if stat.Size() != 0 {
		t.Fatalf("size: got %d, want 0", stat.Size())
	}
}

func TestDirEntriesCarryMetadata(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "file.txt"), []byte("hello"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(filepath.Join(dir, "folder"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("file.txt", filepath.Join(dir, "link")); err != nil {
		t.Fatal(err)
	}

	entries, err := readDirEntries(dir)
	if err != nil {
		t.Fatal(err)
	}
	byName := map[string]DirChild{}
	for _, entry := range entries {
		byName[entry.Name] = entry
	}
	if got := byName["file.txt"]; got.Kind != "file" || got.Size != 5 {
		t.Fatalf("file: got %+v", got)
	}
	if got := byName["folder"]; got.Kind != "directory" {
		t.Fatalf("folder: got %+v", got)
	}
	// A link is reported as the link it is, never followed — the copy recreates
	// it rather than copying what it points at.
	if got := byName["link"]; got.Kind != "symlink" {
		t.Fatalf("link: got %+v", got)
	}
}

func TestMeasureMatchesWhatACopyWrites(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("hello"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(dir, "sub", "deeper"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "sub", "b.bin"), make([]byte, 10), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("a.txt", filepath.Join(dir, "link")); err != nil {
		t.Fatal(err)
	}

	measured, err := measureTree(dir)
	if err != nil {
		t.Fatal(err)
	}
	// Five bytes and ten, and the link is neither a byte nor a file: a copy
	// recreates it as a link, it does not write what it points at.
	if measured.Bytes != 15 || measured.Files != 2 {
		t.Fatalf("got %+v, want 15 bytes and 2 files", measured)
	}

	// One file on its own weighs the same as it does inside a tree.
	single, err := measureTree(filepath.Join(dir, "a.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if single.Bytes != 5 || single.Files != 1 {
		t.Fatalf("single file: got %+v", single)
	}

	// A link names nothing to copy by itself.
	link, err := measureTree(filepath.Join(dir, "link"))
	if err != nil {
		t.Fatal(err)
	}
	if link.Bytes != 0 || link.Files != 0 {
		t.Fatalf("link root: got %+v", link)
	}
}

func TestSymlinkAndRemove(t *testing.T) {
	dir := t.TempDir()
	link := filepath.Join(dir, "link")
	if _, err := symlinkPath("somewhere/else", link); err != nil {
		t.Fatal(err)
	}
	text, err := readlinkPath(link)
	if err != nil {
		t.Fatal(err)
	}
	if text != "somewhere/else" {
		t.Fatalf("link text: got %q", text)
	}

	tree := filepath.Join(dir, "tree")
	if _, err := makeDirPath(filepath.Join(tree, "a", "b"), true); err != nil {
		t.Fatal(err)
	}
	if _, err := removePath(tree); err != nil {
		t.Fatal(err)
	}
	if _, statErr := os.Lstat(tree); !os.IsNotExist(statErr) {
		t.Fatalf("tree survived removal: %v", statErr)
	}
}

func TestRelinkReplacesTarget(t *testing.T) {
	dir := t.TempDir()
	link := filepath.Join(dir, "link")
	if err := os.Symlink("before", link); err != nil {
		t.Skipf("cannot make a symlink here: %v", err)
	}
	if _, err := relinkPath(link, "../after"); err != nil {
		t.Fatal(err)
	}
	// The text is stored as written: a relative target stays relative to the
	// link's own folder, which is what the gesture edits.
	text, err := readlinkPath(link)
	if err != nil {
		t.Fatal(err)
	}
	if text != "../after" {
		t.Fatalf("link text after relink: got %q", text)
	}

	file := filepath.Join(dir, "file")
	if err := os.WriteFile(file, []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	if _, err := relinkPath(file, "target"); err == nil {
		t.Fatal("relinked a regular file")
	}
}
