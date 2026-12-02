package main

// The unpack side: an archive the app built becomes a tree on the host, with the
// app having decided every collision before it sent a byte.

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"os"
	"path/filepath"
	"testing"
)

// archiveOf builds the archive the app would send: the tree under `name`, as
// gzipped tar.
func archiveOf(t *testing.T, source, name string) []byte {
	t.Helper()
	var buffer bytes.Buffer
	gzipWriter := gzip.NewWriter(&buffer)
	tarWriter := tar.NewWriter(gzipWriter)
	if failures := writeTreeArchive(tarWriter, source, name); len(failures) != 0 {
		t.Fatalf("pack failures: %+v", failures)
	}
	if err := tarWriter.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gzipWriter.Close(); err != nil {
		t.Fatal(err)
	}
	return buffer.Bytes()
}

func writeArchiveFile(t *testing.T, data []byte) string {
	t.Helper()
	archive := filepath.Join(t.TempDir(), "upload.tar.gz")
	if err := os.WriteFile(archive, data, 0o600); err != nil {
		t.Fatal(err)
	}
	return archive
}

func unpackArchiveFile(t *testing.T, archive, base string) ([]PackFailure, error) {
	t.Helper()
	file, err := os.Open(archive)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	return unpackStream(file, base)
}

func TestUnpackArchive(t *testing.T) {
	source := t.TempDir()
	if err := os.MkdirAll(filepath.Join(source, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, "sub", "a.txt"), []byte("hello"), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, "empty"), nil, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("sub/a.txt", filepath.Join(source, "link")); err != nil {
		t.Fatal(err)
	}

	archive := writeArchiveFile(t, archiveOf(t, source, "root"))
	base := t.TempDir()

	failures, err := unpackArchiveFile(t, archive, base)
	if err != nil {
		t.Fatal(err)
	}
	if len(failures) != 0 {
		t.Fatalf("unexpected failures: %+v", failures)
	}

	content, readErr := os.ReadFile(filepath.Join(base, "root", "sub", "a.txt"))
	if readErr != nil {
		t.Fatal(readErr)
	}
	if string(content) != "hello" {
		t.Fatalf("content: %q", content)
	}
	info, statErr := os.Stat(filepath.Join(base, "root", "sub", "a.txt"))
	if statErr != nil {
		t.Fatal(statErr)
	}
	if info.Mode().Perm() != 0o640 {
		t.Fatalf("mode: got %o", info.Mode().Perm())
	}
	if link, linkErr := os.Readlink(filepath.Join(base, "root", "link")); linkErr != nil || link != "sub/a.txt" {
		t.Fatalf("link: %q, %v", link, linkErr)
	}
	if empty, emptyErr := os.Stat(filepath.Join(base, "root", "empty")); emptyErr != nil || empty.Size() != 0 {
		t.Fatalf("empty: %v, %v", empty, emptyErr)
	}
}

// The app has already answered the collisions, so what the archive holds replaces
// what is there — a file over a file, a file over a folder — and folders merge.
func TestUnpackReplacesAndMerges(t *testing.T) {
	source := t.TempDir()
	if err := os.MkdirAll(filepath.Join(source, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, "sub", "a.txt"), []byte("new"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, "was-a-folder"), []byte("file"), 0o644); err != nil {
		t.Fatal(err)
	}

	base := t.TempDir()
	// The destination already has the tree, with one file to replace, one
	// sibling to keep, and a folder where the source has a file.
	if err := os.MkdirAll(filepath.Join(base, "root", "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(base, "root", "sub", "a.txt"), []byte("old"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(base, "root", "sub", "keep.txt"), []byte("keep"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(base, "root", "was-a-folder", "inside"), 0o755); err != nil {
		t.Fatal(err)
	}

	archive := writeArchiveFile(t, archiveOf(t, source, "root"))
	failures, err := unpackArchiveFile(t, archive, base)
	if err != nil {
		t.Fatal(err)
	}
	if len(failures) != 0 {
		t.Fatalf("unexpected failures: %+v", failures)
	}

	replaced, _ := os.ReadFile(filepath.Join(base, "root", "sub", "a.txt"))
	if string(replaced) != "new" {
		t.Fatalf("the file was not replaced: %q", replaced)
	}
	kept, _ := os.ReadFile(filepath.Join(base, "root", "sub", "keep.txt"))
	if string(kept) != "keep" {
		t.Fatalf("the merge lost a sibling: %q", kept)
	}
	file, statErr := os.Stat(filepath.Join(base, "root", "was-a-folder"))
	if statErr != nil || file.IsDir() {
		t.Fatalf("the folder in the file's way survived: %v", statErr)
	}
}

// An archive name that climbs out of the destination is never written.
func TestUnpackRefusesEscapingNames(t *testing.T) {
	var buffer bytes.Buffer
	gzipWriter := gzip.NewWriter(&buffer)
	tarWriter := tar.NewWriter(gzipWriter)
	body := []byte("x")
	header := &tar.Header{Name: "../escaped", Mode: 0o644, Size: int64(len(body)), Typeflag: tar.TypeReg}
	if err := tarWriter.WriteHeader(header); err != nil {
		t.Fatal(err)
	}
	if _, err := tarWriter.Write(body); err != nil {
		t.Fatal(err)
	}
	_ = tarWriter.Close()
	_ = gzipWriter.Close()

	base := t.TempDir()
	archive := writeArchiveFile(t, buffer.Bytes())
	if _, err := unpackArchiveFile(t, archive, base); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(base, "..", "escaped")); !os.IsNotExist(err) {
		t.Fatalf("an escaping name was written: %v", err)
	}
}

func TestManifest(t *testing.T) {
	source := t.TempDir()
	if err := os.MkdirAll(filepath.Join(source, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(source, "sub", "a.txt"), []byte("hello"), 0o640); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink("sub/a.txt", filepath.Join(source, "link")); err != nil {
		t.Fatal(err)
	}

	entries, err := readManifest(source)
	if err != nil {
		t.Fatal(err)
	}
	byPath := map[string]ManifestEntry{}
	for _, entry := range entries {
		byPath[entry.Path] = entry
	}
	if root, ok := byPath[""]; !ok || root.Kind != "directory" {
		t.Fatalf("root: %+v", byPath[""])
	}
	if file := byPath["sub/a.txt"]; file.Kind != "file" || file.Size != 5 {
		t.Fatalf("file: %+v", byPath["sub/a.txt"])
	}
	if link := byPath["link"]; link.Kind != "symlink" {
		t.Fatalf("link: %+v", byPath["link"])
	}

	// A missing root is the error the app reads as "nothing to collide with".
	if _, err := readManifest(filepath.Join(source, "nope")); err == nil {
		t.Fatal("a missing root should be an error")
	}
}
