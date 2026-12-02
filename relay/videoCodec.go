package main

// The codec of a clip's video track, read from the file's own header. This is
// the remote half of `src/main/videoCodec.ts`: the pane asks the host before it
// decides a `.mp4` is playable, because an HEVC stream inside a container
// Chromium demuxes plays its sound over a black picture. Only ISOBMFF is read —
// the containers that carry a codec no extension can name.
//
// See docs/design.md, "A container Chromium demuxes is not a stream Chromium
// decodes".

import (
	"io"
	"os"
)

type videoBox struct {
	start int64
	end   int64
}

func u32be(b []byte, o int) uint64 {
	if o < 0 || o+4 > len(b) {
		return 0
	}
	return uint64(b[o])<<24 | uint64(b[o+1])<<16 | uint64(b[o+2])<<8 | uint64(b[o+3])
}

// u64be reads a 64-bit box length as a number. A box that needs more than 53
// bits is a file nobody is previewing; 0 says it is not usable.
func u64be(b []byte, o int) uint64 {
	if o < 0 || o+8 > len(b) {
		return 0
	}
	high := u32be(b, o)
	if high > 0x1fffff {
		return 0
	}
	return high<<32 | u32be(b, o+4)
}

func fourcc(b []byte, o int) string {
	if o < 0 || o+4 > len(b) {
		return ""
	}
	return string(b[o : o+4])
}

func readVideoAt(f *os.File, offset int64, length int) ([]byte, error) {
	buf := make([]byte, length)
	n, err := f.ReadAt(buf, offset)
	if err != nil && err != io.EOF {
		return nil, err
	}
	return buf[:n], nil
}

// findVideoBox walks the boxes between `from` and `to` for the first one named
// `wanted`, answering its payload's range (its own header excluded).
func findVideoBox(f *os.File, from, to int64, wanted string) (*videoBox, error) {
	offset := from
	for offset < to {
		head, err := readVideoAt(f, offset, 16)
		if err != nil {
			return nil, err
		}
		if len(head) < 8 {
			return nil, nil
		}

		size := int64(u32be(head, 0))
		kind := fourcc(head, 4)
		header := int64(8)
		if size == 1 {
			size = int64(u64be(head, 8))
			header = 16
		} else if size == 0 {
			size = to - offset
		}

		if size < header || offset+size > to {
			return nil, nil
		}
		if kind == wanted {
			return &videoBox{start: offset + header, end: offset + size}, nil
		}
		offset += size
	}
	return nil, nil
}

// videoCodecOf answers the codec of the first video track — the `trak` whose
// handler is `vide` — from the `stsd` sample entry that names it. An empty
// answer is "nothing known against it", which the app serves as it stands.
func videoCodecOf(target string) (string, error) {
	// Stat before opening: a FIFO in place of the file would hold an `Open`
	// until a writer arrived, and this is asked for a row the pane believes is a
	// clip.
	opened, err := os.Stat(target)
	if err != nil || !opened.Mode().IsRegular() {
		return "", err
	}

	file, err := os.Open(target)
	if err != nil {
		return "", err
	}
	defer file.Close()

	info, err := file.Stat()
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() {
		return "", nil
	}
	size := info.Size()

	moov, err := findVideoBox(file, 0, size, "moov")
	if err != nil || moov == nil {
		return "", err
	}

	track := moov.start
	for {
		trak, err := findVideoBox(file, track, moov.end, "trak")
		if err != nil || trak == nil {
			return "", err
		}
		track = trak.end

		mdia, err := findVideoBox(file, trak.start, trak.end, "mdia")
		if err != nil {
			return "", err
		}
		if mdia == nil {
			continue
		}

		hdlr, err := findVideoBox(file, mdia.start, mdia.end, "hdlr")
		if err != nil {
			return "", err
		}
		if hdlr == nil {
			continue
		}
		handler, err := readVideoAt(file, hdlr.start+8, 4)
		if err != nil || fourcc(handler, 0) != "vide" {
			if err != nil {
				return "", err
			}
			continue
		}

		minf, err := findVideoBox(file, mdia.start, mdia.end, "minf")
		if err != nil || minf == nil {
			return "", err
		}
		stbl, err := findVideoBox(file, minf.start, minf.end, "stbl")
		if err != nil || stbl == nil {
			return "", err
		}
		stsd, err := findVideoBox(file, stbl.start, stbl.end, "stsd")
		if err != nil || stsd == nil {
			return "", err
		}

		entry, err := readVideoAt(file, stsd.start+8, 16)
		if err != nil || len(entry) < 8 {
			return "", err
		}
		return fourcc(entry, 4), nil
	}
}
