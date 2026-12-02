package main

// The codec a host answers for a clip. The app asks so it can tell a container
// Chromium demuxes from a stream it also decodes; this builds just enough of an
// ISOBMFF tree to put a sample entry where the walk expects it.

import (
	"encoding/binary"
	"os"
	"path/filepath"
	"testing"
)

func testBox(kind string, payload []byte) []byte {
	out := make([]byte, 8+len(payload))
	binary.BigEndian.PutUint32(out, uint32(len(out)))
	copy(out[4:8], kind)
	copy(out[8:], payload)
	return out
}

func TestVideoCodecOf(t *testing.T) {
	// stsd: version/flags, one entry, then the sample entry whose type is the
	// codec. The walk reads sixteen bytes from `stsd.start+8`, so the entry's
	// own box header lands at the right place.
	sample := testBox("avc1", make([]byte, 8))
	stsdPayload := make([]byte, 8+len(sample))
	binary.BigEndian.PutUint32(stsdPayload[4:8], 1)
	copy(stsdPayload[8:], sample)
	stsd := testBox("stsd", stsdPayload)
	stbl := testBox("stbl", stsd)
	minf := testBox("minf", stbl)

	// hdlr: version/flags, pre_defined, handler type, reserved. `vide` is what
	// tells the walk this is the video track.
	hdlrPayload := make([]byte, 24)
	copy(hdlrPayload[8:12], "vide")
	hdlr := testBox("hdlr", hdlrPayload)

	mdia := testBox("mdia", append(hdlr, minf...))
	trak := testBox("trak", mdia)
	moov := testBox("moov", trak)
	ftyp := testBox("ftyp", []byte("isom\x00\x00\x02\x00"))

	dir := t.TempDir()
	target := filepath.Join(dir, "clip.mp4")
	if err := os.WriteFile(target, append(ftyp, moov...), 0o644); err != nil {
		t.Fatal(err)
	}

	codec, err := videoCodecOf(target)
	if err != nil {
		t.Fatal(err)
	}
	if codec != "avc1" {
		t.Fatalf("codec: got %q, want avc1", codec)
	}
}

func TestVideoCodecOfNoMoov(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "clip.mp4")
	if err := os.WriteFile(target, testBox("ftyp", []byte("isom")), 0o644); err != nil {
		t.Fatal(err)
	}
	codec, err := videoCodecOf(target)
	if err != nil {
		t.Fatal(err)
	}
	if codec != "" {
		t.Fatalf("codec: got %q, want none", codec)
	}
}
