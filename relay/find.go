package main

// Find file, walked on the machine the tree is on. The app asks once and the
// relay streams the matches back in batches, so a remote search costs one round
// trip and a walk on the host instead of a listing per directory over the link.
// The walk deliberately does not go through listDirectory: a search needs
// neither the work-tree status nor the disk meter, and reading the tree itself
// keeps a search out of git's way.

import (
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

// FindHit is one match: the entry, and the listing it was read from. The listing
// is what a reveal navigates to.
type FindHit struct {
	Entry DirEntry `json:"entry"`
	Dir   string   `json:"dir"`
}

type FindOutcome struct {
	Found   int  `json:"found"`
	Dirs    int  `json:"dirs"`
	Files   int  `json:"files"`
	Stopped bool `json:"stopped"`
	Limit   bool `json:"limit"`
}

const (
	findResultLimit = 5000
	findBatchHits   = 200
	findBatchMS     = 100
	// How often the walk tells the app where it is, matching FIND_PROGRESS_MS in
	// main/find.ts: a search is open-ended, so progress is a rate and a place
	// rather than a fraction, and about a frame keeps the counters and the folder
	// moving as smoothly as the rest of the interface.
	findProgressMS = 16
)

type findRun struct {
	mu        sync.Mutex
	cancelled bool
}

func (r *findRun) stop() {
	r.mu.Lock()
	r.cancelled = true
	r.mu.Unlock()
}

func (r *findRun) stopped() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.cancelled
}

var findRuns sync.Map

// compileGlob compiles the app's mask semantics (`*`, `?`, `[...]`, everything
// else literal) to a matcher. It mirrors compileMask in shared/selectMask.ts,
// including a class's `!` negation and its first-`]` rule, so a mask means the
// same thing wherever the search runs.
func compileGlob(mask string, caseSensitive bool) func(string) bool {
	runes := []rune(mask)
	var source strings.Builder
	for i := 0; i < len(runes); i++ {
		char := runes[i]
		switch char {
		case '*':
			source.WriteString(".*")
			continue
		case '?':
			source.WriteString(".")
			continue
		case '[':
			if close := globClassEnd(runes, i); close >= 0 {
				source.WriteString(globClassSource(runes[i : close+1]))
				i = close
				continue
			}
		}
		source.WriteString(regexp.QuoteMeta(string(char)))
	}

	prefix := "^"
	if !caseSensitive {
		prefix = "(?i)^"
	}
	re, err := regexp.Compile(prefix + source.String() + "$")
	if err != nil {
		literal := mask
		if !caseSensitive {
			literal = strings.ToLower(literal)
		}
		return func(name string) bool {
			if !caseSensitive {
				name = strings.ToLower(name)
			}
			return name == literal
		}
	}
	return re.MatchString
}

// Where the class opened at `open` ends, or -1 when it never closes.
func globClassEnd(runes []rune, open int) int {
	i := open + 1
	if i < len(runes) && (runes[i] == '!' || runes[i] == '^') {
		i++
	}
	if i < len(runes) && runes[i] == ']' {
		i++
	}
	for ; i < len(runes); i++ {
		if runes[i] == ']' {
			return i
		}
	}
	return -1
}

// One `[...]` class as Go's regexp wants it: `!` negates in the app's glob, a
// backslash is a literal member, and a first `]` is a member rather than the end.
func globClassSource(class []rune) string {
	inner := class[1 : len(class)-1]
	if len(inner) > 0 && inner[0] == '!' {
		inner = append([]rune{'^'}, inner[1:]...)
	}
	var source strings.Builder
	source.WriteString("[")
	for _, char := range inner {
		if char == '\\' || char == ']' {
			source.WriteString("\\")
		}
		source.WriteRune(char)
	}
	source.WriteString("]")
	return source.String()
}

func findMatcher(req Request) func(string) bool {
	if !req.Patterns {
		if req.Mask == "" {
			return func(string) bool { return true }
		}
		if !req.CaseSensitive {
			mask := strings.ToLower(req.Mask)
			return func(name string) bool { return strings.Contains(strings.ToLower(name), mask) }
		}
		return func(name string) bool { return strings.Contains(name, req.Mask) }
	}
	mask := req.Mask
	if mask == "" {
		mask = "*"
	}
	return compileGlob(mask, req.CaseSensitive)
}

func findTree(conn *Conn, req Request, id uint32) (FindOutcome, error) {
	run := &findRun{}
	if req.ID != "" {
		findRuns.Store(req.ID, run)
		defer findRuns.Delete(req.ID)
	}

	start, err := filepath.Abs(req.Path)
	if err != nil {
		return FindOutcome{}, err
	}

	matches := findMatcher(req)
	searchingContent := req.Content != ""
	needle := req.Content
	if searchingContent && !req.CaseSensitive {
		needle = strings.ToLower(needle)
	}

	outcome := FindOutcome{}
	var batch []FindHit
	lastFlush := time.Now()
	lastReport := time.Now()
	current := start
	limitReached := false
	stopNow := false

	flush := func(force bool) {
		if len(batch) == 0 {
			return
		}
		now := time.Now()
		if !force && len(batch) < findBatchHits && now.Sub(lastFlush) < findBatchMS*time.Millisecond {
			return
		}
		_ = conn.SendEvent(Event{
			Type:  "find:hit",
			ID:    req.ID,
			Hits:  batch,
			Found: outcome.Found,
		})
		batch = nil
		lastFlush = now
	}

	// Where the walk is, said at most once per findProgressMS. The counters are
	// exact as of the report, so a reader can show a rate and a place even though
	// the tree has no total to compare them against.
	report := func(force bool) {
		now := time.Now()
		if !force && now.Sub(lastReport) < findProgressMS*time.Millisecond {
			return
		}
		lastReport = now
		_ = conn.SendEvent(Event{
			Type:    "find:progress",
			ID:      req.ID,
			Dirs:    outcome.Dirs,
			Files:   outcome.Files,
			Found:   outcome.Found,
			Current: current,
		})
	}

	addHit := func(entry DirEntry, dir string) {
		outcome.Found++
		batch = append(batch, FindHit{Entry: entry, Dir: dir})
		if outcome.Found >= findResultLimit {
			limitReached = true
		}
	}

	stack := []string{start}
	root := true
	report(true)

	for len(stack) > 0 && !limitReached && !stopNow {
		if run.stopped() {
			outcome.Stopped = true
			break
		}
		dir := stack[len(stack)-1]
		stack = stack[:len(stack)-1]
		current = dir

		dirents, readErr := os.ReadDir(dir)
		if readErr != nil {
			if root {
				return FindOutcome{}, readErr
			}
			continue
		}
		root = false
		outcome.Dirs++
		report(false)

		sort.Slice(dirents, func(a, b int) bool {
			return dirents[a].Name() < dirents[b].Name()
		})

		var children []string
		for _, dirent := range dirents {
			if run.stopped() {
				outcome.Stopped = true
				stopNow = true
				break
			}
			if limitReached {
				break
			}

			entry, entryErr := readEntry(dir, dirent.Name())
			if entryErr != nil {
				continue
			}
			// The counters are what move within one folder; the check is a clock
			// read per entry, which the loop can afford.
			report(false)

			if entry.Kind == "directory" {
				// A symlinked directory is a match like any other, but never a road
				// the walk takes: it may lead back into the tree it came from.
				if req.Recursive && !entry.IsSymlink {
					children = append(children, entry.Path)
				}
				if !searchingContent && matches(entry.Name) {
					addHit(entry, dir)
					flush(false)
				}
				continue
			}

			outcome.Files++
			if !matches(entry.Name) {
				continue
			}

			if searchingContent {
				// Only a regular file has text to hold; a FIFO, a socket or a broken
				// link is skipped rather than opened.
				if entry.Kind != "file" {
					continue
				}
				_, bytes, contentErr := readFileForViewer(entry.Path)
				if run.stopped() {
					outcome.Stopped = true
					stopNow = true
					break
				}
				if contentErr != nil {
					continue
				}
				text := string(bytes)
				if !req.CaseSensitive {
					text = strings.ToLower(text)
				}
				if !strings.Contains(text, needle) {
					continue
				}
			}

			addHit(entry, dir)
			flush(false)
		}

		// Children are pushed in reverse so the stack (read from its top) visits
		// them in name order, and the frontier stays as small as the tree is deep.
		for i := len(children) - 1; i >= 0; i-- {
			stack = append(stack, children[i])
		}
		flush(false)
	}

	flush(true)
	report(true)
	outcome.Limit = limitReached
	return outcome, nil
}
