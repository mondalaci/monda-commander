//go:build unix && !darwin

package main

import (
	"os"
	"syscall"
)

// statExtra is what a listing reads of a stat beyond the size and the
// modification time: when the entry was last accessed, when its inode last
// changed, and how many hard links it has. They are the numbers `ls -lu`,
// `ls -lc` and `ls -li` show, and they are read the way Node's `stat` answers
// them on the app's side of a connection.
//
// On the Unixes that spell the two times `Atim`/`Ctim` — Linux and the BSDs — the
// syscall stat carries them directly. macOS has its own file beside this one.
func statExtra(info os.FileInfo) (atimeMs, ctimeMs float64, links uint64) {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return 0, 0, 0
	}
	return float64(stat.Atim.Sec)*1000 + float64(stat.Atim.Nsec)/1e6,
		float64(stat.Ctim.Sec)*1000 + float64(stat.Ctim.Nsec)/1e6,
		uint64(stat.Nlink)
}
