package main

// One pty-backed shell per id. The relay owns the pty and streams its bytes as
// events; the app's xterm writes back into the same pty. A shell here is as
// real as one in a terminal — job control, signals, TUIs — because it is one.
//
// In a persistent relay the session outlives the connection that started it: on
// disconnect the sink is cleared but the pty keeps running and its output keeps
// filling the ring, so a later connection can attach and be replayed what it
// missed. That is the whole of tmux-style persistence here; see docs/design.md,
// "The connection is long-lived; the protocol is its guest".

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/creack/pty"
)

// How much of a session's output is kept for a reconnecting client. Bounded so a
// chatty shell cannot grow the daemon without limit; a client that is away
// longer than this much output misses the middle and is told so.
const ptyScrollbackBytes = 256 * 1024

// How long a session that has exited is kept after its end, so a client that
// reconnects can still learn the exit and read the last of its output.
const exitedSessionTTL = 10 * time.Minute

// A multiplexer's pane directory is read by asking it, which costs a process, so
// it is read once the output has settled (a command finished, a prompt came
// back) rather than on every chunk of a long one.
const paneCwdDelay = 120 * time.Millisecond

// How long the question "is this a multiplexer client?" is trusted before it is
// asked again, since the shell may start or leave one at any prompt.
const muxCheckTTL = 250 * time.Millisecond

// A tmux answer that takes longer than this is no answer at all.
const tmuxTimeout = time.Second

type PtySession struct {
	id   string
	cmd  *exec.Cmd
	ptmx *os.File

	// mu guards the session's output ring, its current sink, and its exit state.
	// It is held while output is appended *and* sent, so a reattach's snapshot
	// and any output that follows it cannot be delivered out of order.
	mu       sync.Mutex
	out      ringBuffer
	sink     *Conn
	exited   bool
	exitCode int
	signal   *int

	// The last cwd/idle pair announced to the client, so a chunk that changes
	// nothing says nothing. Guarded by mu, like the sink they were sent to.
	stateSent bool
	sentCwd   string
	sentIdle  bool
	sentMux   bool

	// A shell that runs a multiplexer — `tmux` in practice — leaves a client
	// holding the pty, and the client's own /proc cwd stays where the
	// multiplexer was started while the shell in its pane moves about. The
	// pane's directory can only be asked of the multiplexer: paneCwd is its last
	// answer, mux/muxAt cache whether this is a client at all. Guarded by mu.
	paneCwd  string
	panePid  int
	mux      bool
	muxAt    time.Time
	muxTimer *time.Timer
}

var (
	ptyMu   sync.Mutex
	ptyByID = map[string]*PtySession{}
)

func defaultShell() string {
	if shell := os.Getenv("SHELL"); shell != "" {
		return shell
	}
	return "/bin/bash"
}

// spawnPty starts a shell at cwd with the given size. It is left unattached
// (sink nil) so the caller can attach it: output the shell produces before the
// client's create is answered — its prompt — is then replayed exactly once,
// rather than racing a live event. The reader and waiter goroutines own the pty
// after this returns.
func spawnPty(req Request) (*PtySession, error) {
	if req.ID == "" {
		return nil, fsError("EINVAL", "No pty id")
	}
	shell := req.Shell
	if shell == "" {
		shell = defaultShell()
	}
	cols := req.Cols
	if cols < 2 {
		cols = 2
	}
	rows := req.Rows
	if rows < 1 {
		rows = 1
	}

	cmd := exec.Command(shell)
	cmd.Env = append(os.Environ(), "TERM=xterm-256color", "COLORTERM=truecolor")
	if req.Path != "" {
		cmd.Dir = req.Path
	} else if home, err := os.UserHomeDir(); err == nil {
		cmd.Dir = home
	}

	ptmx, err := pty.Start(cmd)
	if err != nil {
		return nil, err
	}
	_ = pty.Setsize(ptmx, &pty.Winsize{Cols: uint16(cols), Rows: uint16(rows)})

	session := &PtySession{
		id:   req.ID,
		cmd:  cmd,
		ptmx: ptmx,
		out:  newRingBuffer(ptyScrollbackBytes),
	}
	ptyMu.Lock()
	ptyByID[req.ID] = session
	ptyMu.Unlock()

	go readPtyOutput(session)
	go waitPty(session)
	return session, nil
}

func readPtyOutput(session *PtySession) {
	buf := make([]byte, 32*1024)
	for {
		n, err := session.ptmx.Read(buf)
		if n > 0 {
			// Append and send under the lock so an attach that is taking its
			// snapshot cannot have a live chunk jump ahead of the replay.
			session.mu.Lock()
			offset := session.out.write(buf[:n])
			if session.sink != nil {
				_ = session.sink.SendEvent(Event{Type: "pty:data", ID: session.id, Data: string(buf[:n]), Offset: offset})
			}
			// A command started, a prompt came back, or a `cd` took effect: the
			// client hears of it now rather than on its next poll.
			announceState(session)
			session.mu.Unlock()
		}
		if err != nil {
			return
		}
	}
}

// exitStatus reads a shell's end the way the local pty does: a normal code, or -1
// and the signal that killed it.
func exitStatus(err error) (int, *int) {
	code := 0
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			code = exitErr.ExitCode()
			if status, ok := exitErr.Sys().(syscall.WaitStatus); ok && status.Signaled() {
				sig := int(status.Signal())
				return -1, &sig
			}
		}
	}
	return code, nil
}

// waitPty records the session's end rather than forgetting it: a client may be
// away when it happens, and on reattach it should still be told. The session is
// kept for a while, then reaped.
func waitPty(session *PtySession) {
	code, signal := exitStatus(session.cmd.Wait())

	session.mu.Lock()
	session.exited = true
	session.exitCode = code
	session.signal = signal
	if session.sink != nil {
		_ = session.sink.SendEvent(Event{Type: "pty:exit", ID: session.id, ExitCode: &code, Signal: signal})
	}
	session.mu.Unlock()

	_ = session.ptmx.Close()
	time.AfterFunc(exitedSessionTTL, func() { removeSessionIfExited(session) })
}

func findPty(id string) *PtySession {
	ptyMu.Lock()
	defer ptyMu.Unlock()
	return ptyByID[id]
}

// attachPty points a session's output at conn and replays what the client missed
// since offset, as one response-and-blob pair so nothing interleaves between the
// snapshot and the stream that follows. The session need not be live: an exited
// one still replays its final output and reports how it ended.
func attachPty(conn *Conn, id uint32, ptyID string, offset int64) {
	session := findPty(ptyID)
	if session == nil {
		_ = conn.SendResponse(id, Response{Ok: false, Error: fsError("ENOENT", "No such pty")})
		return
	}

	session.mu.Lock()
	data, from, lost := session.out.since(offset)
	session.sink = conn
	// This client has heard no state yet, so the one below is news to it even if
	// the session has not moved since the last one was told.
	session.stateSent = false
	next := session.out.next
	exited := session.exited
	code := session.exitCode
	signal := session.signal
	_ = conn.SendResponseWithBlob(id, Response{Ok: true, Data: map[string]any{
		"offset":   next,
		"from":     from,
		"lost":     lost,
		"exited":   exited,
		"exitCode": code,
		"signal":   signal,
	}}, data)
	announceState(session)
	session.mu.Unlock()
}

// detachConn releases every session a connection was attached to. The ptys keep
// running and their output keeps buffering in the ring, so a later connection —
// a re-dial, a new tab, or the app opened again — can attach and be told what it
// missed. A shell lives until it exits, exactly as it would under tmux; nothing
// reaps it just because nobody is watching.
func detachConn(conn *Conn) {
	ptyMu.Lock()
	sessions := make([]*PtySession, 0, len(ptyByID))
	for _, session := range ptyByID {
		sessions = append(sessions, session)
	}
	ptyMu.Unlock()

	for _, session := range sessions {
		session.mu.Lock()
		if session.sink == conn {
			session.sink = nil
		}
		session.mu.Unlock()
	}
}

func removeSessionIfExited(session *PtySession) {
	session.mu.Lock()
	exited := session.exited
	session.mu.Unlock()
	if !exited {
		return
	}
	ptyMu.Lock()
	if ptyByID[session.id] == session {
		delete(ptyByID, session.id)
	}
	ptyMu.Unlock()
}

func writePty(id, data string) error {
	session := findPty(id)
	if session == nil {
		return fsError("ENOENT", "No such pty")
	}
	session.mu.Lock()
	defer session.mu.Unlock()
	_, err := session.ptmx.WriteString(data)
	return err
}

func resizePty(id string, cols, rows int) error {
	session := findPty(id)
	if session == nil {
		return fsError("ENOENT", "No such pty")
	}
	if cols < 2 {
		cols = 2
	}
	if rows < 1 {
		rows = 1
	}
	return pty.Setsize(session.ptmx, &pty.Winsize{Cols: uint16(cols), Rows: uint16(rows)})
}

// killPty ends a session and forgets it at once, so its id can be spawned fresh
// rather than resolving to a corpse on the next create.
func killPty(id string) {
	ptyMu.Lock()
	session := ptyByID[id]
	delete(ptyByID, id)
	ptyMu.Unlock()
	if session == nil {
		return
	}
	session.mu.Lock()
	if session.muxTimer != nil {
		session.muxTimer.Stop()
		session.muxTimer = nil
	}
	session.mu.Unlock()
	_ = session.cmd.Process.Kill()
	_ = session.ptmx.Close()
}

// ptyState reads the same /proc facts the local app reads: the shell's cwd and
// whether it owns the terminal's foreground process group. The pty belongs to
// the relay, so the pid is the relay's child, not a local ssh process — and when
// that child is a multiplexer's client, the pane is asked of the multiplexer
// instead: the client's directory never moves, and its foreground group says
// "at a prompt" for ever, while the pane's own shell answers both.
func ptyState(id string) (string, bool, bool) {
	session := findPty(id)
	if session == nil {
		return "", false, false
	}

	session.mu.Lock()
	cwd, idle, mux := currentState(session)
	pid := 0
	if session.cmd.Process != nil {
		pid = session.cmd.Process.Pid
	}
	session.mu.Unlock()

	// A client that asks wants the truth now, not the answer of the last time
	// the output settled.
	if mux && pid != 0 {
		if path, shell := paneOf(pid); path != "" {
			session.mu.Lock()
			session.paneCwd = path
			session.panePid = shell
			cwd, idle, _ = currentState(session)
			session.mu.Unlock()
		}
	}
	return cwd, idle, mux
}

// currentState is the /proc read with the multiplexer's pane preferred when the
// child is a client of one: the pane's directory, and the pane's shell for the
// prompt question. Called with the session's mu held.
func currentState(session *PtySession) (string, bool, bool) {
	cwd, idle := stateOf(session)
	mux := multiplexed(session)
	if mux {
		if session.paneCwd != "" {
			cwd = session.paneCwd
		}
		if session.panePid != 0 {
			idle = ownsForeground(session.panePid)
		}
	}
	return cwd, idle, mux
}

// multiplexed answers whether the pty's child is a multiplexer's client, cached
// for a moment because a shell may start one at any prompt, and leaving it is
// what puts /proc's answer back in charge. Called with mu held.
func multiplexed(session *PtySession) bool {
	if session.cmd.Process == nil {
		return false
	}
	if time.Since(session.muxAt) < muxCheckTTL {
		return session.mux
	}
	session.muxAt = time.Now()
	session.mux = isMuxClient(session.cmd.Process.Pid)
	if !session.mux {
		session.paneCwd = ""
		session.panePid = 0
	}
	return session.mux
}

// isMuxClient reports whether the process is a multiplexer's client, or is
// running one: `bash` is the pty's child and `tmux attach` its child, and a
// shell that execs the client is the client itself. tmux names itself in its
// process title ("tmux: client"), so the name is a prefix rather than a word.
func isMuxClient(pid int) bool {
	if strings.HasPrefix(commOf(pid), "tmux") {
		return true
	}
	children, err := os.ReadFile(fmt.Sprintf("/proc/%d/task/%d/children", pid, pid))
	if err != nil {
		return false
	}
	for _, field := range strings.Fields(string(children)) {
		child, err := strconv.Atoi(field)
		if err == nil && strings.HasPrefix(commOf(child), "tmux") {
			return true
		}
	}
	return false
}

func commOf(pid int) string {
	comm, err := os.ReadFile(fmt.Sprintf("/proc/%d/comm", pid))
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(comm))
}

// stateOf is the read itself, for a session already in hand.
func stateOf(session *PtySession) (string, bool) {
	if session.cmd.Process == nil {
		return "", false
	}
	pid := session.cmd.Process.Pid

	cwd, err := os.Readlink(fmt.Sprintf("/proc/%d/cwd", pid))
	if err != nil {
		cwd = ""
	}
	return cwd, ownsForeground(pid)
}

// ownsForeground reports whether the process owns its terminal's foreground
// process group: the shell is at a prompt rather than running a child command.
// It is asked of a multiplexer's pane shell too, whose pty is the command line
// the user sees.
func ownsForeground(pid int) bool {
	stat, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return false
	}
	text := string(stat)
	closing := strings.LastIndex(text, ")")
	if closing < 0 {
		return false
	}
	fields := strings.Fields(text[closing+2:])
	// Everything after "comm) " starts at field 3; tpgid is field 8.
	if len(fields) <= 5 {
		return false
	}
	tpgid, convErr := strconv.Atoi(fields[5])
	return convErr == nil && tpgid == pid
}

// announceState tells the attached client where the shell is and whether it is
// at a prompt, if that is news. Called under the session's lock after output is
// appended (and once on attach), so the state a client hears of is the state
// that output left behind — the app's panel follows the shell without polling
// across the network for it. The second return says whether anything was sent.
func announceState(session *PtySession) bool {
	cwd, idle, mux := currentState(session)
	changed := sendState(session, cwd, idle, mux)
	if mux {
		schedulePaneCwd(session)
	}
	return changed
}

// sendState is the compare-and-send half, under mu. A detached session still
// remembers what it last told, and attachPty resets that, so a client that has
// just joined is told even though nothing moved.
func sendState(session *PtySession, cwd string, idle bool, mux bool) bool {
	if session.stateSent && session.sentCwd == cwd && session.sentIdle == idle && session.sentMux == mux {
		return false
	}
	session.stateSent = true
	session.sentCwd = cwd
	session.sentIdle = idle
	session.sentMux = mux
	if session.sink == nil {
		return false
	}
	var cwdPtr *string
	if cwd != "" {
		cwdPtr = &cwd
	}
	_ = session.sink.SendEvent(Event{Type: "pty:state", ID: session.id, Cwd: cwdPtr, Idle: &idle, Mux: &mux})
	return true
}

// schedulePaneCwd asks the multiplexer for its pane's directory once the output
// settles, under mu. A chunk that keeps arriving pushes the read back, so a long
// command costs one tmux process at its end, not one per chunk.
func schedulePaneCwd(session *PtySession) {
	if session.muxTimer != nil {
		session.muxTimer.Stop()
	}
	session.muxTimer = time.AfterFunc(paneCwdDelay, func() { readPaneCwd(session) })
}

// readPaneCwd is the multiplexer's answer, delivered to the client as state.
func readPaneCwd(session *PtySession) {
	pid := 0
	session.mu.Lock()
	session.muxTimer = nil
	if session.cmd.Process != nil {
		pid = session.cmd.Process.Pid
	}
	session.mu.Unlock()

	cwd := ""
	shell := 0
	if pid != 0 {
		cwd, shell = paneOf(pid)
	}

	session.mu.Lock()
	defer session.mu.Unlock()
	if cwd != "" {
		session.paneCwd = cwd
		session.panePid = shell
	}
	next, idle, mux := currentState(session)
	sendState(session, next, idle, mux)
}

// paneOf asks the multiplexer whose client holds this pty for its active pane:
// the directory the pane's shell is in, and that shell's pid. The client is
// found by the tty it was given — our pty — and the server by the sockets in the
// tmux socket directory, since more than one may exist. The pane's shell comes
// back because the prompt question is asked of it: the client shares bash's
// process group and would answer "at a prompt" for ever.
func paneOf(pid int) (string, int) {
	tty, err := os.Readlink(fmt.Sprintf("/proc/%d/fd/0", pid))
	if err != nil || !strings.HasPrefix(tty, "/dev/") {
		return "", 0
	}
	binary, err := exec.LookPath("tmux")
	if err != nil {
		return "", 0
	}
	for _, socket := range tmuxSockets(pid) {
		out, err := tmuxRead(binary, "-S", socket, "list-clients", "-F", "#{client_tty}\t#{pane_current_path}\t#{pane_pid}")
		if err != nil {
			continue
		}
		for _, line := range strings.Split(string(out), "\n") {
			fields := strings.Split(line, "\t")
			if len(fields) < 3 || fields[0] != tty || fields[1] == "" {
				continue
			}
			shell, convErr := strconv.Atoi(fields[2])
			if convErr != nil {
				shell = 0
			}
			return fields[1], shell
		}
	}
	return "", 0
}

// tmuxSockets is where the servers of this user keep their sockets. A server is
// started with the environment of whoever asked first, so TMUX_TMPDIR comes
// from the shell's own rather than from the relay's.
func tmuxSockets(pid int) []string {
	dir := filepath.Join(tmuxTmpDir(pid), fmt.Sprintf("tmux-%d", os.Getuid()))
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	sockets := make([]string, 0, len(entries))
	for _, entry := range entries {
		if entry.Type()&fs.ModeSocket == 0 {
			continue
		}
		sockets = append(sockets, filepath.Join(dir, entry.Name()))
	}
	return sockets
}

func tmuxTmpDir(pid int) string {
	environ, err := os.ReadFile(fmt.Sprintf("/proc/%d/environ", pid))
	if err == nil {
		for _, entry := range strings.Split(string(environ), "\x00") {
			if value := strings.TrimPrefix(entry, "TMUX_TMPDIR="); value != entry && value != "" {
				return value
			}
		}
	}
	return os.TempDir()
}

func tmuxRead(binary string, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(context.Background(), tmuxTimeout)
	defer cancel()
	return exec.CommandContext(ctx, binary, args...).Output()
}

func killAllPtys() {
	ptyMu.Lock()
	sessions := make([]*PtySession, 0, len(ptyByID))
	for _, session := range ptyByID {
		sessions = append(sessions, session)
	}
	ptyByID = map[string]*PtySession{}
	ptyMu.Unlock()
	for _, session := range sessions {
		session.mu.Lock()
		if session.muxTimer != nil {
			session.muxTimer.Stop()
			session.muxTimer = nil
		}
		session.mu.Unlock()
		_ = session.cmd.Process.Kill()
		_ = session.ptmx.Close()
	}
}
