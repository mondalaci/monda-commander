package main

// The file operations the app performs, implemented against the local
// filesystem of whoever the relay runs as. The semantics mirror
// src/main/ipc/fs.ts: no silent clobbering, a trailing separator means "a
// directory", and a move across filesystems falls back to copy-then-remove.
// The relay is the remote/root half of the same contract, so a pane cannot tell
// which side answered except by where the files are.

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"mime"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

type DirEntry struct {
	Name          string  `json:"name"`
	Path          string  `json:"path"`
	Kind          string  `json:"kind"`
	IsSymlink     bool    `json:"isSymlink"`
	SymlinkTarget *string `json:"symlinkTarget"`
	Size          int64   `json:"size"`
	MtimeMs       float64 `json:"mtimeMs"`
	// The entry's access and change times, and its link count — the numbers
	// `ls -lu`, `ls -lc` and `ls -li` show beside the size and the modification
	// time. The row's columns read them; a zero means the platform's stat was not
	// read here, which the app draws as blank.
	AtimeMs float64 `json:"atimeMs"`
	CtimeMs float64 `json:"ctimeMs"`
	Links   uint64  `json:"links"`
	Mode    uint32  `json:"mode"`
	Owner   string  `json:"owner"`
	Group   string  `json:"group"`
}

type DirListing struct {
	Path        string     `json:"path"`
	Parent      *string    `json:"parent"`
	Entries     []DirEntry `json:"entries"`
	HiddenNames []string   `json:"hiddenNames"`
	// Git and Disk are read with the listing rather than as separate requests: a
	// remote pane asks for all three at the same moment, and each request is one
	// round trip. Both are side information — a tree git cannot read, or a
	// filesystem that will not answer, costs the pane those marks and that meter
	// and not its listing.
	Git *GitStatus `json:"git"`
	// GitPending says a repository was found but its status was still being read
	// when the listing had to be answered: the pane asks git on its own then,
	// which is what it always did, rather than waiting on a slow status read.
	GitPending bool       `json:"gitPending"`
	Disk       *DiskUsage `json:"disk"`
}

type FileContent struct {
	Path      string `json:"path"`
	Truncated bool   `json:"truncated"`
}

type ImagePreview struct {
	Mime string `json:"mime"`
}

type CopyFailure struct {
	Path  string   `json:"path"`
	Error *FsError `json:"error"`
}

type CopyOutcome struct {
	Copied      []string      `json:"copied"`
	Failed      []CopyFailure `json:"failed"`
	Destination string        `json:"destination"`
}

type MoveFailure struct {
	Path  string   `json:"path"`
	Error *FsError `json:"error"`
}

type MoveOutcome struct {
	Moved       []string      `json:"moved"`
	Failed      []MoveFailure `json:"failed"`
	Destination string        `json:"destination"`
}

type DeleteFailure struct {
	Path  string   `json:"path"`
	Error *FsError `json:"error"`
}

type DeleteOutcome struct {
	Deleted []string        `json:"deleted"`
	Failed  []DeleteFailure `json:"failed"`
}

type PixelSize struct {
	Width  int `json:"width"`
	Height int `json:"height"`
}

const (
	maxViewBytes  = 8 * 1024 * 1024
	maxRawPreview = 16 * 1024 * 1024
	hideMarker    = ".mchide"
)

func fsError(code, message string) *FsError {
	return &FsError{Code: code, Message: message}
}

// toFsError maps a Go error onto the Node-style codes the renderer already
// understands, so a remote failure reads the same as a local one.
func toFsError(err error) *FsError {
	if err == nil {
		return nil
	}
	var pathErr *os.PathError
	if errors.As(err, &pathErr) {
		err = pathErr.Err
	}
	switch {
	case errors.Is(err, fs.ErrNotExist):
		return fsError("ENOENT", err.Error())
	case errors.Is(err, fs.ErrExist):
		return fsError("EEXIST", err.Error())
	case errors.Is(err, fs.ErrPermission):
		return fsError("EACCES", err.Error())
	case errors.Is(err, syscall.ENOTDIR):
		return fsError("ENOTDIR", err.Error())
	case errors.Is(err, syscall.EISDIR):
		return fsError("EISDIR", err.Error())
	case errors.Is(err, syscall.ENOTEMPTY):
		return fsError("ENOTEMPTY", err.Error())
	case errors.Is(err, syscall.EINVAL):
		return fsError("EINVAL", err.Error())
	case errors.Is(err, syscall.ENOSPC):
		return fsError("ENOSPC", err.Error())
	default:
		return fsError("EUNKNOWN", err.Error())
	}
}

func kindFromMode(mode os.FileMode) string {
	switch {
	case mode.IsDir():
		return "directory"
	case mode.IsRegular():
		return "file"
	case mode&os.ModeSymlink != 0:
		return "symlink"
	case mode&os.ModeSocket != 0:
		return "socket"
	case mode&os.ModeNamedPipe != 0:
		return "fifo"
	case mode&os.ModeDevice != 0 || mode&os.ModeCharDevice != 0:
		return "device"
	default:
		return "unknown"
	}
}

// rawMode returns the Unix mode bits the way Node's `stats.mode` does, type
// bits included. Go's FileMode is a portable representation, so the raw value
// is read from the syscall stat when it is available.
func rawMode(info os.FileInfo) uint32 {
	if stat, ok := info.Sys().(*syscall.Stat_t); ok {
		return uint32(stat.Mode)
	}
	return uint32(info.Mode())
}

// The names a uid and a gid are spelled with, kept per id: a directory of a
// thousand files asks about a handful, and the lookup itself is not free. Both
// caches are filled by identityOf, which every listed entry goes through.
var (
	userNames  sync.Map // uint32 -> string
	groupNames sync.Map // uint32 -> string
)

// userNameFor answers with the uid's own number when nothing names it. That is
// not a failure — a name can come from a directory service the lookup does not
// reach — and a number is what the metadata really holds.
func userNameFor(uid uint32) string {
	number := strconv.FormatUint(uint64(uid), 10)
	if cached, ok := userNames.Load(uid); ok {
		return cached.(string)
	}
	name := number
	if account, err := user.LookupId(number); err == nil && account.Username != "" {
		name = account.Username
	}
	userNames.Store(uid, name)
	return name
}

// groupNameFor is userNameFor's other half, for a gid.
func groupNameFor(gid uint32) string {
	number := strconv.FormatUint(uint64(gid), 10)
	if cached, ok := groupNames.Load(gid); ok {
		return cached.(string)
	}
	name := number
	if group, err := user.LookupGroupId(number); err == nil && group.Name != "" {
		name = group.Name
	}
	groupNames.Store(gid, name)
	return name
}

// identityOf is the owner and group of a stat: the two names the app's status
// bar shows beside a row's mode, exactly as the local listing resolves them from
// /etc/passwd and /etc/group. Empty strings where the platform's stat carries no
// ids at all.
func identityOf(info os.FileInfo) (owner, group string) {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return "", ""
	}
	return userNameFor(stat.Uid), groupNameFor(stat.Gid)
}

func readEntry(dir, name string) (DirEntry, error) {
	full := filepath.Join(dir, name)
	info, err := os.Lstat(full)
	if err != nil {
		return DirEntry{}, err
	}
	isSymlink := info.Mode()&os.ModeSymlink != 0
	targetInfo := info
	if isSymlink {
		if resolved, statErr := os.Stat(full); statErr == nil {
			targetInfo = resolved
		}
	}
	var symlinkTarget *string
	if isSymlink {
		if link, linkErr := os.Readlink(full); linkErr == nil {
			symlinkTarget = &link
		}
	}
	owner, group := identityOf(targetInfo)
	atimeMs, ctimeMs, links := statExtra(targetInfo)
	return DirEntry{
		Name:          name,
		Path:          full,
		Kind:          kindFromMode(targetInfo.Mode()),
		IsSymlink:     isSymlink,
		SymlinkTarget: symlinkTarget,
		Size:          targetInfo.Size(),
		MtimeMs:       float64(targetInfo.ModTime().UnixNano()) / 1e6,
		AtimeMs:       atimeMs,
		CtimeMs:       ctimeMs,
		Links:         links,
		Mode:          rawMode(targetInfo),
		// The target's, as the size and the mode above are: a row shows the file
		// the link leads to.
		Owner: owner,
		Group: group,
	}, nil
}

func parseHiddenNames(text string) []string {
	names := make([]string, 0)
	for _, line := range strings.Split(text, "\n") {
		name := strings.TrimSpace(line)
		if name != "" {
			names = append(names, name)
		}
	}
	return names
}

func readHiddenNames(file string) []string {
	data, err := os.ReadFile(file)
	if err != nil {
		return nil
	}
	return parseHiddenNames(string(data))
}

// How long a listing waits for a work tree's status before answering without it.
// A status read is usually a few milliseconds; in a tree where it is not, the
// rows are worth more than the marks, and the pane asks git again on its own.
const listingGitBudget = 400 * time.Millisecond

func listDirectory(input string) (*DirListing, error) {
	dir, err := filepath.Abs(input)
	if err != nil {
		return nil, err
	}

	// The work tree's status and the disk's occupancy are read alongside the
	// directory, not after it: on a remote the three would otherwise be three
	// round trips, and the marks and the meter would land a frame behind the rows.
	// The status is given a budget, though — a tree whose status read is slow must
	// not hold up the rows — and the answer says so when it ran out.
	statusCh := make(chan *GitStatus, 1)
	go func() {
		if status, statusErr := gitStatus(dir); statusErr == nil {
			statusCh <- status
			return
		}
		statusCh <- nil
	}()
	var disk *DiskUsage
	var waited sync.WaitGroup
	waited.Add(1)
	go func() {
		defer waited.Done()
		if usage, usageErr := diskUsage(dir); usageErr == nil {
			disk = usage
		}
	}()

	dirents, err := os.ReadDir(dir)
	if err != nil {
		waited.Wait()
		return nil, err
	}
	entries := make([]DirEntry, 0, len(dirents))
	for _, d := range dirents {
		entry, entryErr := readEntry(dir, d.Name())
		if entryErr == nil {
			entries = append(entries, entry)
		}
	}
	// The hide file is looked up in the listing just read rather than by a
	// separate stat, exactly as the local listing does.
	var hidden []string
	for _, entry := range entries {
		if entry.Name == hideMarker && entry.Kind != "directory" {
			hidden = readHiddenNames(entry.Path)
			break
		}
	}
	waited.Wait()

	// Wait for git, but not indefinitely: the listing is worth more than the marks.
	var git *GitStatus
	gitPending := false
	select {
	case git = <-statusCh:
	case <-time.After(listingGitBudget):
		gitPending = true
	}

	parent := filepath.Dir(dir)
	var parentPtr *string
	if parent != dir {
		parentPtr = &parent
	}
	return &DirListing{
		Path:        dir,
		Parent:      parentPtr,
		Entries:     entries,
		HiddenNames: hidden,
		Git:         git,
		GitPending:  gitPending,
		Disk:        disk,
	}, nil
}

func looksBinary(data []byte) bool {
	limit := len(data)
	if limit > 8000 {
		limit = 8000
	}
	for i := 0; i < limit; i++ {
		if data[i] == 0 {
			return true
		}
	}
	return false
}

// readFileForViewer returns the metadata and the bytes. The bytes travel as a
// BLOB frame; the metadata carries the truncation flag so the renderer knows
// the tail was dropped rather than the file being that size.
func readFileForViewer(input string) (*FileContent, []byte, error) {
	target, err := filepath.Abs(input)
	if err != nil {
		return nil, nil, err
	}
	f, err := os.Open(target)
	if err != nil {
		return nil, nil, err
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return nil, nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, nil, fsError("EINVAL", fmt.Sprintf("%q is not a regular file", filepath.Base(target)))
	}
	length := info.Size()
	if length > maxViewBytes {
		length = maxViewBytes
	}
	buf := make([]byte, length)
	n, readErr := io.ReadFull(f, buf)
	if readErr != nil && readErr != io.ErrUnexpectedEOF {
		return nil, nil, readErr
	}
	content := buf[:n]
	if looksBinary(content) {
		return nil, nil, fsError("EBINARY", fmt.Sprintf("%q looks binary", filepath.Base(target)))
	}
	return &FileContent{Path: target, Truncated: info.Size() > length}, content, nil
}

func readImageForPreview(input string) (*ImagePreview, []byte, error) {
	target, err := filepath.Abs(input)
	if err != nil {
		return nil, nil, err
	}
	f, err := os.Open(target)
	if err != nil {
		return nil, nil, err
	}
	defer f.Close()

	info, err := f.Stat()
	if err != nil {
		return nil, nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, nil, fsError("EINVAL", fmt.Sprintf("%q is not a regular file", filepath.Base(target)))
	}
	if info.Size() > maxRawPreview {
		return nil, nil, fsError("ELARGE", fmt.Sprintf("%q is too large for a remote preview", filepath.Base(target)))
	}
	data, err := io.ReadAll(io.LimitReader(f, maxRawPreview))
	if err != nil {
		return nil, nil, err
	}
	mimeType := mime.TypeByExtension(filepath.Ext(target))
	if mimeType == "" {
		mimeType = "application/octet-stream"
	}
	return &ImagePreview{Mime: mimeType}, data, nil
}

func writeFile(target string, data []byte) (string, error) {
	resolved, err := filepath.Abs(target)
	if err != nil {
		return "", err
	}
	if info, statErr := os.Lstat(resolved); statErr == nil {
		if info.IsDir() || !info.Mode().IsRegular() {
			return "", fsError("EINVAL", fmt.Sprintf("%q is not a regular file", filepath.Base(resolved)))
		}
	}
	if err := os.WriteFile(resolved, data, 0o644); err != nil {
		return "", err
	}
	return resolved, nil
}

func renameEntry(source, target string) (string, error) {
	from, err := filepath.Abs(source)
	if err != nil {
		return "", err
	}
	to, err := filepath.Abs(target)
	if err != nil {
		return "", err
	}
	if from == to {
		return to, nil
	}
	if from == "/" {
		return "", fsError("EPERM", "Refusing to rename a filesystem root")
	}
	// rename would silently clobber on POSIX, so a collision is an error the
	// pane can surface instead of data loss.
	if _, statErr := os.Lstat(to); statErr == nil {
		return "", fsError("EEXIST", fmt.Sprintf("%q already exists", filepath.Base(to)))
	}
	if err := os.Rename(from, to); err != nil {
		return "", err
	}
	return to, nil
}

func makeDir(dir, name string) (string, error) {
	if name == "" || strings.ContainsRune(name, 0) {
		return "", fsError("EINVAL", "No directory name")
	}
	base := dir
	if base == "" {
		base, _ = os.Getwd()
	}
	base, err := filepath.Abs(base)
	if err != nil {
		return "", err
	}
	target := name
	if !filepath.IsAbs(name) {
		target = filepath.Join(base, name)
	}
	target, err = filepath.Abs(target)
	if err != nil {
		return "", err
	}
	// Creation is deliberately not recursive: a name already there or one whose
	// parent is not is the honest answer rather than a chain of folders.
	if err := os.Mkdir(target, 0o755); err != nil {
		if errors.Is(err, fs.ErrExist) {
			return "", fsError("EEXIST", fmt.Sprintf("%q already exists", filepath.Base(target)))
		}
		return "", err
	}
	return target, nil
}

// copyTree copies a file, a directory recursively, or a symlink as a symlink.
// The destination must not exist; the callers enforce that and this keeps the
// final write exclusive.
func copyTree(from, to string) error {
	info, err := os.Lstat(from)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		link, linkErr := os.Readlink(from)
		if linkErr != nil {
			return linkErr
		}
		return os.Symlink(link, to)
	}
	if info.IsDir() {
		if mkErr := os.Mkdir(to, info.Mode().Perm()); mkErr != nil {
			return mkErr
		}
		entries, readErr := os.ReadDir(from)
		if readErr != nil {
			return readErr
		}
		for _, entry := range entries {
			if cpErr := copyTree(filepath.Join(from, entry.Name()), filepath.Join(to, entry.Name())); cpErr != nil {
				return cpErr
			}
		}
		return os.Chtimes(to, time.Now(), info.ModTime())
	}
	if !info.Mode().IsRegular() {
		return fsError("ENOTSUP", fmt.Sprintf("cannot copy %q", filepath.Base(from)))
	}
	in, err := os.Open(from)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(to, os.O_WRONLY|os.O_CREATE|os.O_EXCL, info.Mode().Perm())
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(out, in)
	closeErr := out.Close()
	if copyErr != nil {
		return copyErr
	}
	if closeErr != nil {
		return closeErr
	}
	return os.Chtimes(to, time.Now(), info.ModTime())
}

// resolveDestination mirrors the local copy/move destination rules: a relative
// path resolves against the pane that made the gesture, and a trailing
// separator asks for a directory.
func resolveDestination(destination, baseDir string) (dest string, forceDirectory bool, err error) {
	base := baseDir
	if base == "" {
		base, _ = os.Getwd()
	}
	base, err = filepath.Abs(base)
	if err != nil {
		return "", false, err
	}
	dest = destination
	if !filepath.IsAbs(dest) {
		dest = filepath.Join(base, dest)
	}
	dest, err = filepath.Abs(dest)
	if err != nil {
		return "", false, err
	}
	forceDirectory = strings.HasSuffix(destination, "/") || strings.HasSuffix(destination, "\\")
	return dest, forceDirectory, nil
}

func validSources(sources []string) []string {
	valid := make([]string, 0, len(sources))
	for _, source := range sources {
		if source != "" {
			valid = append(valid, source)
		}
	}
	return valid
}

// destinationPattern is the mask a destination's last component asks for: a "*"
// stands for the source entry's own name, so "*.backup" copies a.txt to
// a.txt.backup. It is the classic two-pane file manager's mask, and the app's
// shared/destination.ts holds the same rule for the local and cross cases. A
// destination that ends in a separator asks for a folder by name, so nothing in
// it is a mask.
func destinationPattern(destination string, forceDirectory bool) string {
	if forceDirectory {
		return ""
	}
	name := filepath.Base(destination)
	if strings.Contains(name, "*") {
		return name
	}
	return ""
}

// patternedName is the name a source takes under a mask: every "*" in it is the
// source's own name, extension and all.
func patternedName(pattern, sourceName string) string {
	return strings.ReplaceAll(pattern, "*", sourceName)
}

func copyEntries(sources []string, destination, baseDir string) (*CopyOutcome, error) {
	dest, forceDirectory, err := resolveDestination(destination, baseDir)
	if err != nil {
		return nil, err
	}
	valid := validSources(sources)

	// A "*" in the last component names each entry rather than being a name: the
	// destination is then the folder that mask sits in.
	pattern := destinationPattern(destination, forceDirectory)

	var destStats os.FileInfo
	if pattern == "" {
		if info, statErr := os.Lstat(dest); statErr == nil {
			destStats = info
		}
	}
	intoDirectory := pattern != "" || (destStats != nil && destStats.IsDir()) ||
		(destStats == nil && (forceDirectory || len(valid) > 1))

	if intoDirectory && destStats != nil && !destStats.IsDir() {
		return nil, fsError("ENOTDIR", fmt.Sprintf("%q is not a directory", filepath.Base(dest)))
	}
	if !intoDirectory && len(valid) > 1 {
		return nil, fsError("ENOTDIR", "Copying several entries needs an existing destination directory")
	}

	destDir := dest
	if pattern != "" || !intoDirectory {
		destDir = filepath.Dir(dest)
	}
	if intoDirectory && destStats == nil {
		if mkErr := os.MkdirAll(destDir, 0o755); mkErr != nil {
			return nil, mkErr
		}
	}
	copied := make([]string, 0, len(valid))
	failed := make([]CopyFailure, 0)

	for _, source := range valid {
		from, absErr := filepath.Abs(source)
		if absErr != nil {
			failed = append(failed, CopyFailure{Path: source, Error: toFsError(absErr)})
			continue
		}
		to := dest
		if pattern != "" {
			to = filepath.Join(destDir, patternedName(pattern, filepath.Base(from)))
		} else if intoDirectory {
			to = filepath.Join(dest, filepath.Base(from))
		}
		// A copy onto itself — a mask that leaves the name alone, or a destination
		// naming the entry being copied — is refused rather than overwriting the
		// source it would still be reading from.
		if from == to {
			failed = append(failed, CopyFailure{Path: from, Error: fsError("EINVAL", "The source and the destination are the same")})
			continue
		}
		if _, statErr := os.Lstat(to); statErr == nil {
			message := fmt.Sprintf("%q already exists", filepath.Base(to))
			if intoDirectory {
				message = fmt.Sprintf("%q already exists in %q", filepath.Base(to), destDir)
			}
			failed = append(failed, CopyFailure{Path: from, Error: fsError("EEXIST", message)})
			continue
		}
		if strings.HasPrefix(to, from+string(os.PathSeparator)) {
			failed = append(failed, CopyFailure{Path: from, Error: fsError("EINVAL", "Cannot copy a directory into itself")})
			continue
		}
		if cpErr := copyTree(from, to); cpErr != nil {
			failed = append(failed, CopyFailure{Path: from, Error: toFsError(cpErr)})
			continue
		}
		copied = append(copied, to)
	}
	return &CopyOutcome{Copied: copied, Failed: failed, Destination: destDir}, nil
}

func moveEntries(sources []string, destination, baseDir string) (*MoveOutcome, error) {
	dest, forceDirectory, err := resolveDestination(destination, baseDir)
	if err != nil {
		return nil, err
	}
	valid := validSources(sources)

	// A "*" in the last component names each entry rather than being a name: the
	// destination is then the folder that mask sits in.
	pattern := destinationPattern(destination, forceDirectory)

	var destStats os.FileInfo
	if pattern == "" {
		if info, statErr := os.Lstat(dest); statErr == nil {
			destStats = info
		}
	}
	intoDirectory := pattern != "" || (destStats != nil && destStats.IsDir()) ||
		(destStats == nil && (forceDirectory || len(valid) > 1))

	if intoDirectory && destStats != nil && !destStats.IsDir() {
		return nil, fsError("ENOTDIR", fmt.Sprintf("%q is not a directory", filepath.Base(dest)))
	}
	if !intoDirectory && len(valid) > 1 {
		return nil, fsError("ENOTDIR", "Moving several entries needs an existing destination directory")
	}

	destDir := dest
	if pattern != "" || !intoDirectory {
		destDir = filepath.Dir(dest)
	}
	if intoDirectory && destStats == nil {
		if mkErr := os.MkdirAll(destDir, 0o755); mkErr != nil {
			return nil, mkErr
		}
	}
	moved := make([]string, 0, len(valid))
	failed := make([]MoveFailure, 0)

	for _, source := range valid {
		from, absErr := filepath.Abs(source)
		if absErr != nil {
			failed = append(failed, MoveFailure{Path: source, Error: toFsError(absErr)})
			continue
		}
		to := dest
		if pattern != "" {
			to = filepath.Join(destDir, patternedName(pattern, filepath.Base(from)))
		} else if intoDirectory {
			to = filepath.Join(dest, filepath.Base(from))
		}
		if from == to {
			continue
		}
		if from == "/" {
			failed = append(failed, MoveFailure{Path: from, Error: fsError("EPERM", "Refusing to move a filesystem root")})
			continue
		}
		if _, statErr := os.Lstat(to); statErr == nil {
			message := fmt.Sprintf("%q already exists", filepath.Base(to))
			if intoDirectory {
				message = fmt.Sprintf("%q already exists in %q", filepath.Base(to), destDir)
			}
			failed = append(failed, MoveFailure{Path: from, Error: fsError("EEXIST", message)})
			continue
		}
		if strings.HasPrefix(to, from+string(os.PathSeparator)) {
			failed = append(failed, MoveFailure{Path: from, Error: fsError("EINVAL", "Cannot move a directory into itself")})
			continue
		}
		renameErr := os.Rename(from, to)
		if renameErr != nil && errors.Is(renameErr, syscall.EXDEV) {
			if cpErr := copyTree(from, to); cpErr != nil {
				failed = append(failed, MoveFailure{Path: from, Error: toFsError(cpErr)})
				continue
			}
			if rmErr := os.RemoveAll(from); rmErr != nil {
				failed = append(failed, MoveFailure{Path: from, Error: toFsError(rmErr)})
				continue
			}
			renameErr = nil
		}
		if renameErr != nil {
			failed = append(failed, MoveFailure{Path: from, Error: toFsError(renameErr)})
			continue
		}
		moved = append(moved, to)
	}
	return &MoveOutcome{Moved: moved, Failed: failed, Destination: destDir}, nil
}

func deleteEntries(targets []string) (*DeleteOutcome, error) {
	deleted := make([]string, 0, len(targets))
	failed := make([]DeleteFailure, 0)
	for _, target := range targets {
		if target == "" {
			continue
		}
		resolved, err := filepath.Abs(target)
		if err != nil {
			failed = append(failed, DeleteFailure{Path: target, Error: toFsError(err)})
			continue
		}
		if resolved == "/" {
			failed = append(failed, DeleteFailure{Path: resolved, Error: fsError("EPERM", "Refusing to delete a filesystem root")})
			continue
		}
		// force:false keeps a missing or protected path an error instead of a
		// silent success, so existence is checked before the recursive remove.
		if _, statErr := os.Lstat(resolved); statErr != nil {
			failed = append(failed, DeleteFailure{Path: resolved, Error: toFsError(statErr)})
			continue
		}
		if err := os.RemoveAll(resolved); err != nil {
			failed = append(failed, DeleteFailure{Path: resolved, Error: toFsError(err)})
			continue
		}
		deleted = append(deleted, resolved)
	}
	return &DeleteOutcome{Deleted: deleted, Failed: failed}, nil
}

// HideOutcome is what a .mchide write did: the file it wrote (or, for a removal,
// looked at) and the names it could not spell in it — an empty name, or one
// spanning lines, cannot be a line of that file without hiding something else.
type HideOutcome struct {
	File    string   `json:"file"`
	Refused []string `json:"refused"`
}

// listableHiddenName is whether a name can be written as one line of a .mchide
// file.
func listableHiddenName(name string) bool {
	return strings.TrimSpace(name) != "" && !strings.ContainsAny(name, "\r\n")
}

// addHiddenNames appends names to a directory's .mchide file as one set — one read
// and one write, because the menu hides a marked selection in one call and a
// remote pane pays a round trip for it. It is idempotent, adds the newline the
// previous writer might have left out so the first new name cannot join the last
// line, and reports the names the format cannot spell while still writing the
// rest.
func addHiddenNames(dir string, names []string) (*HideOutcome, error) {
	if dir == "" || len(names) == 0 {
		return nil, fsError("EINVAL", "No entry to hide")
	}
	resolved, err := filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	file := filepath.Join(resolved, hideMarker)
	out := &HideOutcome{File: file, Refused: make([]string, 0)}

	wanted := make([]string, 0, len(names))
	for _, name := range names {
		if listableHiddenName(name) {
			wanted = append(wanted, strings.TrimSpace(name))
		} else {
			out.Refused = append(out.Refused, name)
		}
	}
	if len(wanted) == 0 {
		return out, nil
	}

	existing, readErr := os.ReadFile(file)
	if readErr != nil && !errors.Is(readErr, fs.ErrNotExist) {
		return nil, readErr
	}
	listed := make(map[string]bool)
	for _, name := range parseHiddenNames(string(existing)) {
		listed[name] = true
	}
	content := string(existing)
	if content != "" && !strings.HasSuffix(content, "\n") {
		content += "\n"
	}
	added := false
	for _, name := range wanted {
		if listed[name] {
			continue
		}
		listed[name] = true
		content += name + "\n"
		added = true
	}
	if !added {
		return out, nil
	}
	if err := os.WriteFile(file, []byte(content), 0o644); err != nil {
		return nil, err
	}
	return out, nil
}

// removeHiddenNames takes names out of a directory's .mchide file, the same set
// the add takes. Only the lines that spell them are dropped — every other line,
// blank ones included, is rewritten exactly as it was read — names the file does
// not list leave it alone, and the file is never created.
func removeHiddenNames(dir string, names []string) (*HideOutcome, error) {
	if dir == "" || len(names) == 0 {
		return nil, fsError("EINVAL", "No entry to take out of the hide list")
	}
	resolved, err := filepath.Abs(dir)
	if err != nil {
		return nil, err
	}
	file := filepath.Join(resolved, hideMarker)
	out := &HideOutcome{File: file, Refused: make([]string, 0)}

	wanted := make(map[string]bool)
	for _, name := range names {
		if listableHiddenName(name) {
			wanted[strings.TrimSpace(name)] = true
		} else {
			out.Refused = append(out.Refused, name)
		}
	}
	if len(wanted) == 0 {
		return out, nil
	}

	existing, readErr := os.ReadFile(file)
	if readErr != nil {
		if errors.Is(readErr, fs.ErrNotExist) {
			return out, nil
		}
		return nil, readErr
	}
	lines := strings.Split(string(existing), "\n")
	kept := make([]string, 0, len(lines))
	for _, line := range lines {
		if !wanted[strings.TrimSpace(line)] {
			kept = append(kept, line)
		}
	}
	if len(kept) == len(lines) {
		return out, nil
	}
	if err := os.WriteFile(file, []byte(strings.Join(kept, "\n")), 0o644); err != nil {
		return nil, err
	}
	return out, nil
}

func directorySize(input string) (int64, error) {
	root, err := filepath.Abs(input)
	if err != nil {
		return 0, err
	}
	var total int64
	err = filepath.WalkDir(root, func(current string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			// Only the folder the user asked about can fail the answer; an
			// unreadable subdirectory is simply not part of what can be counted.
			if current == root {
				return walkErr
			}
			return nil
		}
		if entry.IsDir() {
			return nil
		}
		info, infoErr := entry.Info()
		if infoErr != nil {
			return nil
		}
		total += info.Size()
		return nil
	})
	if err != nil {
		return 0, err
	}
	return total, nil
}

func canExec(name string) bool {
	_, err := exec.LookPath(name)
	return err == nil
}

// DiskUsage is the occupancy of the filesystem holding a path, in bytes. It
// mirrors the local answer: `used` is what `df` calls used (the total less the
// free blocks), while `free` is what the running user may still write. `mount`
// is the mount point the path's filesystem is mounted at, matched by the longest
// one that holds it, or null when `/proc` is not available.
type DiskUsage struct {
	Total int64   `json:"total"`
	Used  int64   `json:"used"`
	Free  int64   `json:"free"`
	Mount *string `json:"mount"`
}

func diskUsage(input string) (*DiskUsage, error) {
	path, err := filepath.Abs(input)
	if err != nil {
		return nil, err
	}
	var stat syscall.Statfs_t
	if err := syscall.Statfs(path, &stat); err != nil {
		return nil, err
	}
	blockSize := int64(stat.Bsize)
	return &DiskUsage{
		Total: blockSize * int64(stat.Blocks),
		Used:  blockSize * (int64(stat.Blocks) - int64(stat.Bfree)),
		Free:  blockSize * int64(stat.Bavail),
		Mount: mountPointFor(path),
	}, nil
}

// MountRecord is one mount /proc/self/mountinfo names: where it is, what it is,
// and what it is mounted from.
type MountRecord struct {
	Mount  string
	FsType string
	Source string
}

// readMounts lists every mount /proc/self/mountinfo names, deduplicated by mount
// point — a later line overmounts an earlier one at the same place, so the last
// one is what is actually there. Nil on a host without /proc.
func readMounts() []MountRecord {
	data, err := os.ReadFile("/proc/self/mountinfo")
	if err != nil {
		return nil
	}
	byMount := map[string]MountRecord{}
	order := []string{}
	for _, line := range strings.Split(string(data), "\n") {
		if line == "" {
			continue
		}
		fields := strings.Split(line, " ")
		if len(fields) < 5 {
			continue
		}
		separator := -1
		for i, field := range fields {
			if field == "-" {
				separator = i
				break
			}
		}
		if separator < 0 || separator+2 >= len(fields) {
			continue
		}
		mount := decodeMountPath(fields[4])
		if _, seen := byMount[mount]; !seen {
			order = append(order, mount)
		}
		byMount[mount] = MountRecord{
			Mount:  mount,
			FsType: fields[separator+1],
			Source: fields[separator+2],
		}
	}
	records := make([]MountRecord, 0, len(order))
	for _, mount := range order {
		records = append(records, byMount[mount])
	}
	return records
}

// mountPointFor reads the longest mount point in /proc/self/mountinfo that holds
// the path, so a directory on a nested mount answers with the inner one rather
// than the root. Null when the file cannot be read.
func mountPointFor(target string) *string {
	best := ""
	for _, record := range readMounts() {
		if !isWithinMount(target, record.Mount) {
			continue
		}
		if len(record.Mount) > len(best) {
			best = record.Mount
		}
	}
	if best == "" {
		return nil
	}
	return &best
}

// MountUsage is one of a host's mounted filesystems, for the app's occupancy
// dropdown: the same reading DiskUsage carries, plus what the mount is and where
// it comes from.
type MountUsage struct {
	Mount  string `json:"mount"`
	Total  int64  `json:"total"`
	Used   int64  `json:"used"`
	Free   int64  `json:"free"`
	FsType string `json:"fsType"`
	Source string `json:"source"`
}

// virtualFS names the filesystem types that are not a place a user browses: the
// kernel's own interfaces, the memory filesystems, and the per-package images of
// snaps and AppImages. The mount holding the pane is offered whatever its type,
// because that is where the user already is.
var virtualFS = map[string]bool{
	"proc":            true,
	"sysfs":           true,
	"devtmpfs":        true,
	"devpts":          true,
	"tmpfs":           true,
	"ramfs":           true,
	"cgroup":          true,
	"cgroup2":         true,
	"securityfs":      true,
	"debugfs":         true,
	"tracefs":         true,
	"configfs":        true,
	"fusectl":         true,
	"bpf":             true,
	"pstore":          true,
	"mqueue":          true,
	"hugetlbfs":       true,
	"efivarfs":        true,
	"autofs":          true,
	"binfmt_misc":     true,
	"rpc_pipefs":      true,
	"selinuxfs":       true,
	"nsfs":            true,
	"overlay":         true,
	"squashfs":        true,
	"fuse.portal":     true,
	"fuse.gvfsd-fuse": true,
	"fuse.lxcfs":      true,
}

// isVirtualMount reports whether a mount is something the system mounted for
// itself rather than a place to browse. An AppImage mounts its own image under
// /tmp/.mount_… for as long as it runs, and a pane can be inside one.
func isVirtualMount(record MountRecord) bool {
	if virtualFS[record.FsType] {
		return true
	}
	return strings.HasPrefix(record.Mount, "/tmp/.mount_")
}

// mountsFor lists the host's mounted filesystems, each weighed with the same
// statfs the occupancy chip's own reading uses. A mount whose usage cannot be
// read — a stale network handle, a device pulled out — is left out rather than
// offered as a place to go, and so is one this user cannot browse. Sorted by
// mount point, so / leads.
func mountsFor(input string) ([]MountUsage, error) {
	probe, err := filepath.Abs(input)
	if err != nil {
		return nil, err
	}
	current := mountPointFor(probe)
	usages := []MountUsage{}
	for _, record := range readMounts() {
		isCurrent := current != nil && record.Mount == *current
		if !isCurrent && isVirtualMount(record) {
			continue
		}
		if !isCurrent && !canBrowse(record.Mount) {
			continue
		}
		var stat syscall.Statfs_t
		if err := syscall.Statfs(record.Mount, &stat); err != nil {
			continue
		}
		blockSize := int64(stat.Bsize)
		usages = append(usages, MountUsage{
			Mount:  record.Mount,
			Total:  blockSize * int64(stat.Blocks),
			Used:   blockSize * (int64(stat.Blocks) - int64(stat.Bfree)),
			Free:   blockSize * int64(stat.Bavail),
			FsType: record.FsType,
			Source: record.Source,
		})
	}
	sort.Slice(usages, func(i, j int) bool { return usages[i].Mount < usages[j].Mount })
	return usages, nil
}

// canBrowse reports whether this user may list a directory. A listing reads the
// directory and searches it for its entries, so a place that fails either is not
// somewhere a pane can go: /boot/efi is root's on a stock Ubuntu, and offering it
// would only be a permission error one click later. R_OK|X_OK, as access(2)
// spells them.
func canBrowse(dir string) bool {
	return syscall.Access(dir, 0x4|0x1) == nil
}

// decodeMountPath undoes the octal escapes /proc uses for a path (`\040` for a
// space, and so on).
func decodeMountPath(raw string) string {
	var out strings.Builder
	for i := 0; i < len(raw); i++ {
		if raw[i] == '\\' && i+3 < len(raw) {
			if value, err := strconv.ParseInt(raw[i+1:i+4], 8, 32); err == nil {
				out.WriteByte(byte(value))
				i += 3
				continue
			}
		}
		out.WriteByte(raw[i])
	}
	return out.String()
}

// isWithinMount reports whether target sits at or under mount, on a path
// boundary.
func isWithinMount(target, mount string) bool {
	if mount == "/" {
		return strings.HasPrefix(target, "/")
	}
	prefix := mount
	if !strings.HasSuffix(prefix, "/") {
		prefix += "/"
	}
	return target == mount || strings.HasPrefix(target, prefix)
}

// decodeBlobJSON is a small helper for operations whose response is only JSON;
// it keeps the dispatch table readable.
func decodeBlobJSON(payload []byte, v any) error {
	return json.Unmarshal(payload, v)
}

// watchers is the registry of directory polls. The app refcounts a watch in
// main; the relay does the same so two panes on one directory share one poll.
var watchers = struct {
	sync.Mutex
	m map[string]*dirWatcher
}{m: map[string]*dirWatcher{}}

type dirWatcher struct {
	path  string
	refs  int
	stop  chan struct{}
	state map[string]fileStamp
}

type fileStamp struct {
	size  int64
	mtime int64
}
