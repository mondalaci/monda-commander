package main

// A file streamed to the app in one request.
//
// The per-file copies used to read with `fs:readChunk`, which is a request and
// a response per chunk: a large chunk amortised the link's latency, but it also
// made the progress bar step by that whole chunk. This is the other shape — the
// host reads the file and pushes a BLOB frame **per read syscall**, so the app
// hears about the bytes as they are read rather than after a large chunk.
//
// The buffer is 32 KiB, which is the ordinary `io.Copy` size and the unit of a
// read: a frame header is nine bytes of it. A slow write on the app's side holds
// the socket, so the host is not asked to buffer the file.
//
// See docs/design.md, "Opening a file on a host is a copy here".

import (
	"io"
	"os"
	"path/filepath"
)

const streamFrameBytes = 32 * 1024

func streamFile(conn *Conn, req Request, id uint32) {
	target, err := filepath.Abs(req.Path)
	if err != nil {
		_ = conn.SendResponse(id, Response{Ok: false, Error: toFsError(err)})
		return
	}

	file, err := os.Open(target)
	if err != nil {
		_ = conn.SendResponse(id, Response{Ok: false, Error: toFsError(err)})
		return
	}
	defer file.Close()

	info, err := file.Stat()
	if err != nil {
		_ = conn.SendResponse(id, Response{Ok: false, Error: toFsError(err)})
		return
	}
	if !info.Mode().IsRegular() {
		_ = conn.SendResponse(id, Response{Ok: false, Error: fsError("EINVAL", "Not a regular file")})
		return
	}

	limit := int64(req.Length)
	if limit > 0 && info.Size() > limit {
		// The app's stat said it was small enough; a file that grew past the
		// ceiling must not be copied short and opened as if it were whole.
		_ = conn.SendResponse(id, Response{Ok: false, Error: fsError("EFBIG", "The file is too large to copy")})
		return
	}

	if req.Offset > 0 {
		if _, err := file.Seek(req.Offset, io.SeekStart); err != nil {
			_ = conn.SendResponse(id, Response{Ok: false, Error: toFsError(err)})
			return
		}
	}

	buffer := make([]byte, streamFrameBytes)
	sent := int64(0)
	for {
		read, readErr := file.Read(buffer)
		if read > 0 {
			if limit > 0 && sent+int64(read) > limit {
				_ = conn.SendResponse(id, Response{Ok: false, Error: fsError("EFBIG", "The file grew past the copy limit")})
				return
			}
			if err := conn.WriteBlob(id, buffer[:read]); err != nil {
				// The connection went away; there is no one to answer.
				return
			}
			sent += int64(read)
		}
		if readErr == io.EOF {
			break
		}
		if readErr != nil {
			_ = conn.SendResponse(id, Response{Ok: false, Error: toFsError(readErr)})
			return
		}
	}

	_ = conn.SendResponse(id, Response{Ok: true, Data: map[string]any{"size": info.Size()}})
}
