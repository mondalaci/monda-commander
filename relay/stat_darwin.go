//go:build darwin

package main

import (
	"os"
	"syscall"
)

// statExtra is statExtra for macOS, whose stat spells the access and change
// times `Atimespec`/`Ctimespec`; see stat_unix.go for what the three answers are.
func statExtra(info os.FileInfo) (atimeMs, ctimeMs float64, links uint64) {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return 0, 0, 0
	}
	return float64(stat.Atimespec.Sec)*1000 + float64(stat.Atimespec.Nsec)/1e6,
		float64(stat.Ctimespec.Sec)*1000 + float64(stat.Ctimespec.Nsec)/1e6,
		uint64(stat.Nlink)
}
