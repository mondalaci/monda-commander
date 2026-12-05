package main

// The primitives a copy between two targets is built from. A copy whose source
// and destination are the same target is answered by fs.go alone, exactly as it
// always was; when the two are different hosts (or a host and this machine) no
// filesystem sees both ends, so the app in the middle reads the source in
// chunks and writes them to the destination. These are the chunks and the small
// amount of metadata such a transfer needs — a listing is too coarse to ask
// about one path, and fs:read refuses a binary file.
//
// See docs/design.md, "A copy between two hosts proxies its bytes".

import (
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
)

// The most one chunk carries. The app reads and writes one of these at a time,
// so a transfer's progress is drawn as often as the link allows without holding
// a whole file in memory.
const maxChunkBytes = 8 * 1024 * 1024

// EntryInfo is what a transfer asks about one path: enough to decide whether it
// is a folder, a file or a link, and to copy the mode the file ends up with.
// Lstat, never Stat: a link is recreated as the link it is, as the local copy
// does, rather than followed to whatever it points at.
type EntryInfo struct {
	Kind    string  `json:"kind"`
	Size    int64   `json:"size"`
	Mode    uint32  `json:"mode"`
	MtimeMs float64 `json:"mtimeMs"`
}

func statPath(input string, follow bool) (*EntryInfo, error) {
	target, err := filepath.Abs(input)
	if err != nil {
		return nil, err
	}
	stat := os.Lstat
	if follow {
		stat = os.Stat
	}
	info, err := stat(target)
	if err != nil {
		return nil, err
	}
	return &EntryInfo{
		Kind:    kindFromMode(info.Mode()),
		Size:    info.Size(),
		Mode:    rawMode(info),
		MtimeMs: float64(info.ModTime().UnixMilli()),
	}, nil
}

// makeDirPath creates one directory, or a missing chain of them when the caller
// asks for it — a destination folder the transfer dialog named but that does not
// exist yet is the reason the recursive form exists.
func makeDirPath(input string, recursive bool) (string, error) {
	target, err := filepath.Abs(input)
	if err != nil {
		return "", err
	}
	if recursive {
		err = os.MkdirAll(target, 0o755)
	} else {
		err = os.Mkdir(target, 0o755)
	}
	if err != nil {
		return "", err
	}
	return target, nil
}

// DirChild is one folder's child, metadata included: a walk asks a directory once
// rather than asking about every entry in it, which over a link is the difference
// between a round trip per folder and one per file. Lstat semantics — a link is
// reported as the link it is, as `os.ReadDir`'s own Info does.
type DirChild struct {
	Name    string  `json:"name"`
	Kind    string  `json:"kind"`
	Size    int64   `json:"size"`
	Mode    uint32  `json:"mode"`
	MtimeMs float64 `json:"mtimeMs"`
}

// readDirEntries lists a directory's own children and what each one is. A copy
// walking a tree asks this rather than for a listing: a listing also reads the
// work tree's git status and the filesystem's occupancy, which is the last thing
// a walk wants to pay for once per folder.
func readDirEntries(input string) ([]DirChild, error) {
	target, err := filepath.Abs(input)
	if err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(target)
	if err != nil {
		return nil, err
	}
	children := make([]DirChild, 0, len(entries))
	for _, entry := range entries {
		info, infoErr := entry.Info()
		if infoErr != nil {
			// One unreadable child is left out rather than failing the folder: a
			// transfer reports the entry it cannot read when it reaches it.
			continue
		}
		children = append(children, DirChild{
			Name:    entry.Name(),
			Kind:    kindFromMode(info.Mode()),
			Size:    info.Size(),
			Mode:    rawMode(info),
			MtimeMs: float64(info.ModTime().UnixMilli()),
		})
	}
	return children, nil
}

// Measure is what a tree will cost to copy: the bytes a copy writes and the
// number of regular files it holds — the two numbers the progress dialog's Total
// bar and its "12 of 340 files" are drawn from.
type Measure struct {
	Bytes int64 `json:"bytes"`
	Files int64 `json:"files"`
}

// measureTree weighs a tree on the host it lives on, in one walk. The app cannot
// do this over the link: a directory at a time is a round trip at a time, and a
// folder like `.vscode-server` holds tens of thousands of them, which is the
// "Measuring…" that never ends. Here it is one `filepath.WalkDir`, and the cost
// is the host's own disk rather than the network's latency.
//
// The count is the one `copyTree` writes: a link is recreated as a link and
// contributes nothing — neither bytes nor a file — and a special file is not
// copied at all. An unreadable child is left out rather than failing the tree;
// the copy will report the entry it cannot read when it reaches it.
func measureTree(input string) (*Measure, error) {
	root, err := filepath.Abs(input)
	if err != nil {
		return nil, err
	}
	measured := &Measure{}

	rootInfo, err := os.Lstat(root)
	if err != nil {
		return nil, err
	}
	if rootInfo.Mode()&os.ModeSymlink != 0 {
		return measured, nil
	}
	if !rootInfo.IsDir() {
		if rootInfo.Mode().IsRegular() {
			measured.Bytes = rootInfo.Size()
			measured.Files = 1
		}
		return measured, nil
	}

	err = filepath.WalkDir(root, func(_ string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if entry.IsDir() {
			return nil
		}
		info, infoErr := entry.Info()
		if infoErr != nil {
			return nil
		}
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return nil
		}
		measured.Bytes += info.Size()
		measured.Files++
		return nil
	})
	if err != nil {
		return nil, err
	}
	return measured, nil
}

// readChunk answers the bytes at `offset`, up to `length`. A short answer is the
// end of the file, which is what a caller reads to stop asking.
func readChunk(input string, offset int64, length int) ([]byte, error) {
	if length <= 0 {
		length = maxChunkBytes
	}
	if length > maxChunkBytes {
		length = maxChunkBytes
	}
	target, err := filepath.Abs(input)
	if err != nil {
		return nil, err
	}
	f, err := os.Open(target)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	if offset > 0 {
		if _, err := f.Seek(offset, io.SeekStart); err != nil {
			return nil, err
		}
	}
	buf := make([]byte, length)
	n, readErr := io.ReadFull(f, buf)
	if readErr != nil && readErr != io.ErrUnexpectedEOF && readErr != io.EOF {
		return nil, readErr
	}
	return buf[:n], nil
}

// writeChunk puts `data` at `offset`, creating the file when it is not there.
// `truncate` is the first chunk of a fresh copy: the file is emptied before the
// bytes go in, so a destination left over from an earlier attempt is not half
// overwritten. The mode is the source's, and only applies when the file is made.
func writeChunk(input string, offset int64, data []byte, mode uint32, truncate bool) (int64, error) {
	target, err := filepath.Abs(input)
	if err != nil {
		return 0, err
	}
	flags := os.O_WRONLY | os.O_CREATE
	if truncate && offset == 0 {
		flags |= os.O_TRUNC
	}
	perm := os.FileMode(mode & 0o7777)
	if perm == 0 {
		perm = 0o644
	}
	f, err := os.OpenFile(target, flags, perm)
	if err != nil {
		return 0, err
	}
	defer f.Close()

	if _, err := f.WriteAt(data, offset); err != nil {
		return 0, err
	}
	// The first chunk is where the file is made, so it is also where the source's
	// mode is stamped — the caller is not made to pay a second request for it. A
	// create is masked by the process umask, hence the chmod.
	if truncate && offset == 0 {
		if err := f.Chmod(os.FileMode(mode & 0o7777)); err != nil {
			return 0, err
		}
	}
	return offset + int64(len(data)), nil
}

func chmodPath(input string, mode uint32) (string, error) {
	target, err := filepath.Abs(input)
	if err != nil {
		return "", err
	}
	if err := os.Chmod(target, os.FileMode(mode&0o7777)); err != nil {
		return "", err
	}
	return target, nil
}

// symlinkPath recreates a link as a link: the text stored in it, not what it
// points at. A taken name is the caller's collision to ask about, so nothing is
// replaced here.
func symlinkPath(link, input string) (string, error) {
	target, err := filepath.Abs(input)
	if err != nil {
		return "", err
	}
	if err := os.Symlink(link, target); err != nil {
		return "", err
	}
	return target, nil
}

func readlinkPath(input string) (string, error) {
	target, err := filepath.Abs(input)
	if err != nil {
		return "", err
	}
	link, err := os.Readlink(target)
	if err != nil {
		return "", err
	}
	return link, nil
}

// relinkPath replaces what an existing symlink points at. The target is kept
// exactly as typed — relative means the link's own directory, and a dangling
// target is the user's to choose — so unlike symlinkPath it is not made
// absolute. A temp symlink in the same directory is renamed over the old one,
// which is the atomic replacement: a failure before the rename leaves the old
// link in place, and there is never a moment with no link at all.
func relinkPath(input, target string) (string, error) {
	link, err := filepath.Abs(input)
	if err != nil {
		return "", err
	}
	if target == "" || strings.ContainsRune(target, 0) {
		return "", fsError("EINVAL", "A symbolic link needs a target")
	}
	info, err := os.Lstat(link)
	if err != nil {
		return "", err
	}
	if info.Mode()&os.ModeSymlink == 0 {
		return "", fsError("EINVAL", fmt.Sprintf("%q is not a symbolic link", filepath.Base(link)))
	}
	existing, err := os.Readlink(link)
	if err != nil {
		return "", err
	}
	if existing == target {
		return link, nil
	}

	temp, err := os.CreateTemp(filepath.Dir(link), ".mclink-*")
	if err != nil {
		return "", err
	}
	tempName := temp.Name()
	if err := temp.Close(); err != nil {
		os.Remove(tempName)
		return "", err
	}
	// CreateTemp made a regular file; the symlink needs the name, not the file.
	if err := os.Remove(tempName); err != nil {
		return "", err
	}
	if err := os.Symlink(target, tempName); err != nil {
		return "", err
	}
	if err := os.Rename(tempName, link); err != nil {
		os.Remove(tempName)
		return "", err
	}
	return link, nil
}

// removePath takes back a half-written entry when a copy is stopped, and is how
// one side's entry is removed once a cross-host move has landed it on the other.
func removePath(input string) (string, error) {
	target, err := filepath.Abs(input)
	if err != nil {
		return "", err
	}
	if target == "/" {
		return "", fsError("EPERM", "Refusing to remove a filesystem root")
	}
	if err := os.RemoveAll(target); err != nil {
		return "", err
	}
	return target, nil
}
