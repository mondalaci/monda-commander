package main

// The unpack side of a cross-target transfer, and the two small operations it
// needs. A copy *into* a host is the pack stream run the other way: the app walks
// the local tree, writes it as a gzipped tar and sends it to the destination's
// relay, which extracts it there. Covering a tree's bytes over the link a chunk
// at a time — rather than a request per file — is what makes the two directions
// cost the same.
//
// See docs/design.md, "A copy between two hosts proxies its bytes".

import (
	"archive/tar"
	"compress/gzip"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

// ManifestEntry is one path under a root, as the manifest reports it: relative to
// that root ("" is the root itself). The app compares a source tree with what is
// already at the destination before it sends anything, so every collision can be
// asked about up front — a stream cannot stop mid-file to ask.
type ManifestEntry struct {
	Path string `json:"path"`
	Kind string `json:"kind"`
	Size int64  `json:"size"`
	Mode uint32 `json:"mode"`
}

// readManifest lists a tree for that comparison, following no links. A root that
// is not there is an error (the app reads ENOENT as "nothing to collide with").
func readManifest(input string) ([]ManifestEntry, error) {
	root, err := filepath.Abs(input)
	if err != nil {
		return nil, err
	}
	rootInfo, err := os.Lstat(root)
	if err != nil {
		return nil, err
	}

	entries := make([]ManifestEntry, 0, 64)
	add := func(relative string, info os.FileInfo) {
		entries = append(entries, ManifestEntry{
			Path: relative,
			Kind: kindFromMode(info.Mode()),
			Size: info.Size(),
			Mode: rawMode(info),
		})
	}
	add("", rootInfo)
	if !rootInfo.IsDir() {
		return entries, nil
	}

	err = filepath.WalkDir(root, func(current string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if current == root {
			return nil
		}
		info, infoErr := entry.Info()
		if infoErr != nil {
			return nil
		}
		relative, relErr := filepath.Rel(root, current)
		if relErr != nil {
			return nil
		}
		add(filepath.ToSlash(relative), info)
		return nil
	})
	return entries, err
}

// An unpack session: the app streams an archive in chunks and this side feeds
// them to a tar reader as they arrive. The pipe is the backpressure — a chunk is
// written only when the extractor is ready for it — so neither side has to buffer
// a tree, and the bytes are on disk as fast as they are made, not after a whole
// archive has been gathered.
type unpackSession struct {
	conn     *Conn
	writer   *io.PipeWriter
	done     chan struct{}
	failures []PackFailure
	err      error
}

var unpackRuns sync.Map // string -> *unpackSession

func beginUnpack(conn *Conn, id, base string) error {
	if id == "" {
		return fsError("EINVAL", "No transfer id")
	}
	if _, loaded := unpackRuns.Load(id); loaded {
		return fsError("EEXIST", "That transfer is already unpacking")
	}
	reader, writer := io.Pipe()
	session := &unpackSession{conn: conn, writer: writer, done: make(chan struct{})}
	unpackRuns.Store(id, session)

	go func() {
		failures, err := unpackStream(reader, base)
		session.failures = failures
		session.err = err
		_ = reader.CloseWithError(err)
		close(session.done)
	}()
	return nil
}

// unpackChunk hands one chunk to the extractor. It blocks while the extractor is
// busy, which is what keeps a fast packer from outrunning the host's disk.
func unpackChunk(id string, data []byte) error {
	value, ok := unpackRuns.Load(id)
	if !ok {
		return fsError("ENOENT", "No transfer is unpacking here")
	}
	_, err := value.(*unpackSession).writer.Write(data)
	return err
}

// endUnpack closes the stream and answers with what could not be written.
func endUnpack(id string) ([]PackFailure, error) {
	value, ok := unpackRuns.LoadAndDelete(id)
	if !ok {
		return nil, fsError("ENOENT", "No transfer is unpacking here")
	}
	session := value.(*unpackSession)
	_ = session.writer.Close()
	<-session.done
	return session.failures, session.err
}

func cancelUnpack(id string) {
	value, ok := unpackRuns.LoadAndDelete(id)
	if !ok {
		return
	}
	session := value.(*unpackSession)
	_ = session.writer.CloseWithError(fsError("EABORTED", "unpack cancelled"))
	<-session.done
}

// stopUnpacksFor gives up every unpack a connection holds: the stream cannot go
// on without it, and a half-extracted tree is the app's to report.
func stopUnpacksFor(conn *Conn) {
	unpackRuns.Range(func(key, value any) bool {
		session := value.(*unpackSession)
		if session.conn == conn {
			unpackRuns.Delete(key)
			_ = session.writer.CloseWithError(fsError("ECLOSED", "The connection ended"))
			<-session.done
		}
		return true
	})
}

// cleanEntryName turns an archive name into a path that cannot leave the folder
// it is extracted into: no absolute names, no `..`.
func cleanEntryName(name string) (string, bool) {
	if name == "" {
		return "", false
	}
	slashed := filepath.ToSlash(name)
	if strings.HasPrefix(slashed, "/") {
		return "", false
	}
	parts := make([]string, 0, 8)
	for _, part := range strings.Split(slashed, "/") {
		if part == "" || part == "." {
			continue
		}
		if part == ".." {
			return "", false
		}
		parts = append(parts, part)
	}
	if len(parts) == 0 {
		return "", false
	}
	return filepath.Join(parts...), true
}

// unpackStream extracts a gzipped tar into `base`, replacing what is in the way
// and merging folders. The app has already decided every collision — the archive
// holds only the entries the user said to write — so there is nobody to ask here;
// what cannot be written is collected and reported.
func unpackStream(source io.Reader, base string) ([]PackFailure, error) {
	gzipReader, err := gzip.NewReader(source)
	if err != nil {
		return nil, err
	}
	defer gzipReader.Close()

	root, err := filepath.Abs(base)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(root, 0o755); err != nil {
		return nil, err
	}

	failures := []PackFailure{}
	type dirMode struct {
		path string
		mode os.FileMode
	}
	dirModes := []dirMode{}
	fail := func(name string, err error) {
		failures = append(failures, PackFailure{Path: name, Error: *toFsError(err)})
	}

	reader := tar.NewReader(gzipReader)
	for {
		header, nextErr := reader.Next()
		if nextErr == io.EOF {
			break
		}
		if nextErr != nil {
			return failures, nextErr
		}

		relative, ok := cleanEntryName(header.Name)
		if !ok {
			continue
		}
		target := filepath.Join(root, relative)
		existing, statErr := os.Lstat(target)
		exists := statErr == nil

		switch header.Typeflag {
		case tar.TypeDir:
			if exists && !existing.IsDir() {
				if rmErr := os.RemoveAll(target); rmErr != nil {
					fail(header.Name, rmErr)
					continue
				}
			}
			if mkErr := os.MkdirAll(target, 0o755); mkErr != nil {
				fail(header.Name, mkErr)
				continue
			}
			dirModes = append(dirModes, dirMode{target, os.FileMode(header.Mode & 0o7777)})

		case tar.TypeSymlink:
			if exists {
				if rmErr := os.RemoveAll(target); rmErr != nil {
					fail(header.Name, rmErr)
					continue
				}
			}
			if linkErr := os.Symlink(header.Linkname, target); linkErr != nil {
				fail(header.Name, linkErr)
			}

		case tar.TypeReg, tar.TypeRegA:
			if exists {
				if removeErr := os.RemoveAll(target); removeErr != nil {
					fail(header.Name, removeErr)
					continue
				}
			}
			if mkErr := os.MkdirAll(filepath.Dir(target), 0o755); mkErr != nil {
				fail(header.Name, mkErr)
				continue
			}
			mode := os.FileMode(header.Mode & 0o7777)
			if mode == 0 {
				mode = 0o644
			}
			out, createErr := os.OpenFile(target, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, mode)
			if createErr != nil {
				fail(header.Name, createErr)
				continue
			}
			_, copyErr := io.Copy(out, reader)
			closeErr := out.Close()
			if copyErr != nil {
				fail(header.Name, copyErr)
				continue
			}
			if closeErr != nil {
				fail(header.Name, closeErr)
				continue
			}
			// The create mode is masked by the umask, so the exact mode is set
			// once the bytes are in.
			if chmodErr := os.Chmod(target, mode); chmodErr != nil {
				fail(header.Name, chmodErr)
			}

		default:
			// A hard link, fifo or device is not something the pack writes.
		}
	}

	// A folder may be read-only; it is only safe to become so once it is filled,
	// deepest first.
	for index := len(dirModes) - 1; index >= 0; index -= 1 {
		entry := dirModes[index]
		if mode := entry.mode; mode != 0 {
			_ = os.Chmod(entry.path, mode)
		}
	}
	return failures, nil
}
