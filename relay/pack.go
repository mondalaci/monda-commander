package main

// The pack side of a cross-target transfer. A tree is written as a gzipped tar
// over one response: the source's own host walks it and streams the bytes, the
// app consumes them and writes the entries where the destination is. That is the
// difference between "one stream" and "one round trip per file", which is what
// makes copying a folder of small files from a host bearable at all.
//
// The archive is ours on both ends, so the format is fixed rather than
// negotiated: GNU tar (long names, no PAX), gzip. Symlinks travel as symlinks
// and special files are left out, exactly as the chunked copy leaves them.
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

// How much compressed stream one BLOB frame carries. The app counts progress per
// entry, so this only trades frame overhead against the size of one write.
const packChunkBytes = 1 << 20

// The packs running on this daemon, by the id their transfer carries, so a
// stopped transfer can stop the pack: the bytes are produced on the host, and
// a cancelled copy must not keep reading its disk for a stream nobody reads.
var packRuns sync.Map // string -> chan struct{}

// PackFailure is an entry the pack could not read. It is not fatal: the rest of
// the tree still streams, and the app reports these beside the entries it wrote.
type PackFailure struct {
	Path  string  `json:"path"`
	Error FsError `json:"error"`
}

// writeTreeArchive writes `root` into the tar stream under `name` — the name the
// tree takes at the destination, which is its own basename for a copy into a
// directory and the new name for a single-entry rename. Entries are walked
// depth first, so the app sees a directory before its children and can keep what
// it finds at the destination in step with the stream.
func writeTreeArchive(tw *tar.Writer, root, name string) []PackFailure {
	failures := []PackFailure{}
	fail := func(path string, err error) {
		failures = append(failures, PackFailure{Path: path, Error: *toFsError(err)})
	}

	err := filepath.WalkDir(root, func(current string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			fail(current, walkErr)
			if entry != nil && entry.IsDir() {
				return fs.SkipDir
			}
			return nil
		}

		relative, relErr := filepath.Rel(root, current)
		if relErr != nil {
			fail(current, relErr)
			return nil
		}
		archiveName := name
		if relative != "." {
			archiveName = name + "/" + filepath.ToSlash(relative)
		}

		info, infoErr := entry.Info()
		if infoErr != nil {
			fail(current, infoErr)
			if entry.IsDir() {
				return fs.SkipDir
			}
			return nil
		}

		// A link is recreated as the link it is, never followed: what it points
		// at is not necessarily inside the tree.
		if info.Mode()&os.ModeSymlink != 0 {
			link, linkErr := os.Readlink(current)
			if linkErr != nil {
				fail(current, linkErr)
				return nil
			}
			header, headerErr := tar.FileInfoHeader(info, link)
			if headerErr != nil {
				fail(current, headerErr)
				return nil
			}
			header.Name = archiveName
			header.Format = tar.FormatGNU
			if err := tw.WriteHeader(header); err != nil {
				return err
			}
			return nil
		}

		if info.IsDir() {
			header, headerErr := tar.FileInfoHeader(info, "")
			if headerErr != nil {
				fail(current, headerErr)
				return fs.SkipDir
			}
			header.Name = archiveName
			header.Format = tar.FormatGNU
			if err := tw.WriteHeader(header); err != nil {
				return err
			}
			return nil
		}

		if !info.Mode().IsRegular() {
			// A socket, fifo or device is not something a copy makes.
			return nil
		}

		header, headerErr := tar.FileInfoHeader(info, "")
		if headerErr != nil {
			fail(current, headerErr)
			return nil
		}
		header.Name = archiveName
		header.Format = tar.FormatGNU
		if err := tw.WriteHeader(header); err != nil {
			return err
		}

		file, openErr := os.Open(current)
		if openErr != nil {
			fail(current, openErr)
			// The header claimed a size; the stream must still be consistent, so
			// the app is told the entry failed and skips its bytes — but tar has
			// already promised them. Close the archive instead: a wrong stream is
			// worse than a failed transfer.
			return openErr
		}
		defer file.Close()
		if _, copyErr := io.Copy(tw, file); copyErr != nil {
			return copyErr
		}
		return nil
	})
	if err != nil {
		fail(root, err)
	}
	return failures
}

// packTree streams `req.Path` as a gzipped tar over the connection: the archives
// are produced on a goroutine, read a chunk at a time and written as BLOB frames
// belonging to `id`, and the response that closes the request carries the entries
// that could not be read.
func packTree(conn *Conn, req Request, id uint32, done <-chan struct{}) {
	// The name the tree takes at the destination is one path component; anything
	// else would let the archive write outside the folder it is unpacked into.
	if req.Root == "" || strings.ContainsAny(req.Root, "/\\\x00") {
		_ = conn.SendResponse(id, Response{Ok: false, Error: fsError("EINVAL", "No archive name")})
		return
	}

	reader, writer := io.Pipe()

	var failures []PackFailure
	go func() {
		// Level 4 rather than the default 6: about twice the speed for a few per
		// cent more bytes. The pack runs on the *host's* CPU while the app reads,
		// so a slow or busy host must not be the stream's bottleneck.
		gzipWriter, levelErr := gzip.NewWriterLevel(writer, 4)
		if levelErr != nil {
			_ = writer.CloseWithError(levelErr)
			return
		}
		tarWriter := tar.NewWriter(gzipWriter)
		failures = writeTreeArchive(tarWriter, req.Path, req.Root)
		closeErr := tarWriter.Close()
		if err := gzipWriter.Close(); closeErr == nil {
			closeErr = err
		}
		_ = writer.CloseWithError(closeErr)
	}()

	buffer := make([]byte, packChunkBytes)
	filled := 0
	send := func() error {
		if filled == 0 {
			return nil
		}
		if err := conn.WriteBlob(id, buffer[:filled]); err != nil {
			return err
		}
		filled = 0
		return nil
	}
	for {
		select {
		case <-done:
			// Stop reading: the writer blocks on the pipe until it is closed.
			_ = reader.CloseWithError(fsError("EABORTED", "pack cancelled"))
			_ = conn.SendResponse(id, Response{Ok: false, Error: fsError("EABORTED", "pack cancelled")})
			return
		default:
		}

		// The pipe hands over whatever the gzip writer just produced — small
		// pieces — so they are gathered into one full frame before it is sent:
		// one frame per megabyte instead of one per write, and no header and
		// allocation per 32 kB of a tree.
		read, err := reader.Read(buffer[filled:])
		filled += read
		if filled == len(buffer) {
			if writeErr := send(); writeErr != nil {
				_ = reader.CloseWithError(writeErr)
				return
			}
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			_ = reader.CloseWithError(err)
			_ = send()
			_ = conn.SendResponse(id, Response{Ok: false, Error: toFsError(err)})
			return
		}
	}
	if err := send(); err != nil {
		_ = reader.CloseWithError(err)
		return
	}

	if err := conn.SendResponse(id, Response{Ok: true, Data: map[string]any{"failed": failures}}); err != nil {
		return
	}
}

// startPack registers a pack's stop channel under its transfer id.
func startPack(id string) chan struct{} {
	done := make(chan struct{})
	if id != "" {
		packRuns.Store(id, done)
	}
	return done
}

func finishPack(id string) {
	if id != "" {
		packRuns.Delete(id)
	}
}

// stopPack stops a pack the app has given up on.
func stopPack(id string) {
	if stopped, ok := packRuns.LoadAndDelete(id); ok {
		close(stopped.(chan struct{}))
	}
}
