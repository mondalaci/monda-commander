package main

// The user's quick cd bookmarks on this host, kept in a file of their own under
// XDG_CONFIG_HOME (default ~/.config/monda/quick-cd.json). The app stores the
// local target's list in its userData; a relay target stores its list here so a
// bookmark belongs to the user@host whose paths it names, not to whichever
// machine happened to connect. The format matches the local file: an object with
// a `directories` array of absolute paths in the user's order.

import (
	"encoding/json"
	"os"
	"path/filepath"
)

type quickCdDocument struct {
	Directories []string `json:"directories"`
}

// quickCdConfigHome mirrors what main's userData is locally, but for the user
// the relay runs as, on the host the paths are on.
func quickCdConfigHome() string {
	if dir := os.Getenv("XDG_CONFIG_HOME"); dir != "" && filepath.IsAbs(dir) {
		return dir
	}
	return filepath.Join(homeDir(), ".config")
}

func quickCdPath() string {
	return filepath.Join(quickCdConfigHome(), "monda", "quick-cd.json")
}

// readQuickCd answers the remembered directories, or an empty list when the file
// is absent or unreadable. A mangled or missing state file is simply an empty
// hotlist, as it is locally: there is nothing to recover, and an error would
// only get in the way of adding the first bookmark.
func readQuickCd() ([]string, error) {
	data, err := os.ReadFile(quickCdPath())
	if err != nil {
		return []string{}, nil
	}
	var document quickCdDocument
	if err := json.Unmarshal(data, &document); err != nil || document.Directories == nil {
		return []string{}, nil
	}
	clean := make([]string, 0, len(document.Directories))
	for _, entry := range document.Directories {
		if entry != "" {
			clean = append(clean, entry)
		}
	}
	return clean, nil
}

// writeQuickCd replaces the file whole, through a temporary file in the same
// directory and a rename, so a stopped write cannot leave a half list where the
// last good one was. A write that cannot be made is an error the app reports and
// reverts its rows over, rather than a silent success the next visit contradicts.
func writeQuickCd(directories []string) error {
	clean := make([]string, 0, len(directories))
	for _, entry := range directories {
		if entry != "" {
			clean = append(clean, entry)
		}
	}
	payload, err := json.Marshal(quickCdDocument{Directories: clean})
	if err != nil {
		return err
	}
	path := quickCdPath()
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".quick-cd-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if _, err := tmp.Write(payload); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpName, path)
}
