package main

// The pack side of a cross-target transfer: a tree becomes one gzipped tar, so
// the app pays one stream instead of one round trip per file.

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"io"
	"os"
	"path/filepath"
	"testing"
)

func TestPackArchive(t *testing.T) {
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

	var archived bytes.Buffer
	gzipWriter := gzip.NewWriter(&archived)
	tarWriter := tar.NewWriter(gzipWriter)
	failures := writeTreeArchive(tarWriter, source, "root")
	if len(failures) != 0 {
		t.Fatalf("unexpected failures: %+v", failures)
	}
	if err := tarWriter.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gzipWriter.Close(); err != nil {
		t.Fatal(err)
	}

	reader, err := gzip.NewReader(&archived)
	if err != nil {
		t.Fatal(err)
	}
	entries := map[string]*tar.Header{}
	contents := map[string]string{}
	tarReader := tar.NewReader(reader)
	for {
		header, nextErr := tarReader.Next()
		if nextErr == io.EOF {
			break
		}
		if nextErr != nil {
			t.Fatal(nextErr)
		}
		entries[header.Name] = header
		if header.Typeflag == tar.TypeReg {
			body, readErr := io.ReadAll(tarReader)
			if readErr != nil {
				t.Fatal(readErr)
			}
			contents[header.Name] = string(body)
		}
	}

	// The tree is rooted at the name it will take at the destination, so the app
	// never has to know the source's own path to place it.
	if _, ok := entries["root"]; !ok {
		t.Fatalf("the root entry is missing: %v", keys(entries))
	}
	if header := entries["root/sub"]; header == nil || !header.FileInfo().IsDir() {
		t.Fatalf("subfolder is not a directory: %+v", entries["root/sub"])
	}
	if got := contents["root/sub/a.txt"]; got != "hello" {
		t.Fatalf("file content: got %q", got)
	}
	if header := entries["root/sub/a.txt"]; header == nil || header.Mode&0o777 != 0o640 {
		t.Fatalf("mode not carried: %+v", entries["root/sub/a.txt"])
	}
	if header := entries["root/empty"]; header == nil || header.Size != 0 {
		t.Fatalf("empty file: %+v", entries["root/empty"])
	}
	link := entries["root/link"]
	if link == nil || link.Typeflag != tar.TypeSymlink || link.Linkname != "sub/a.txt" {
		t.Fatalf("link: %+v", link)
	}
}

// A name with a slash in it would be the "new name" of a single-entry copy; the
// archive is the same shape, so the long-name path has to survive the round trip.
func TestPackLongName(t *testing.T) {
	source := t.TempDir()
	long := bytes.Repeat([]byte("n"), 120)
	name := string(long)
	if err := os.WriteFile(filepath.Join(source, name), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}

	var archived bytes.Buffer
	gzipWriter := gzip.NewWriter(&archived)
	tarWriter := tar.NewWriter(gzipWriter)
	if failures := writeTreeArchive(tarWriter, source, "root"); len(failures) != 0 {
		t.Fatalf("unexpected failures: %+v", failures)
	}
	_ = tarWriter.Close()
	_ = gzipWriter.Close()

	reader, err := gzip.NewReader(&archived)
	if err != nil {
		t.Fatal(err)
	}
	found := ""
	tarReader := tar.NewReader(reader)
	for {
		header, nextErr := tarReader.Next()
		if nextErr == io.EOF {
			break
		}
		if nextErr != nil {
			t.Fatal(nextErr)
		}
		if header.Typeflag == tar.TypeReg {
			found = header.Name
		}
	}
	if found != "root/"+name {
		t.Fatalf("long name: got %q", found)
	}
}

func keys[V any](m map[string]V) []string {
	out := make([]string, 0, len(m))
	for key := range m {
		out = append(out, key)
	}
	return out
}
