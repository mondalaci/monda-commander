package main

import "testing"

// The occupancy chip's dropdown lists the machine's places, not the kernel's own
// interfaces or a package's private image: the pane's own mount is the exception,
// so a pane inside a tmpfs or an AppImage still has the row it is standing on.
func TestMountsFor(t *testing.T) {
	usages, err := mountsFor("/")
	if err != nil {
		t.Fatalf("mounts: %v", err)
	}
	if len(usages) == 0 {
		t.Skip("this host does not list its mounts")
	}

	sawRoot := false
	for _, usage := range usages {
		if usage.Mount == "" || usage.FsType == "" || usage.Source == "" {
			t.Errorf("incomplete row: %+v", usage)
		}
		if usage.Total <= 0 {
			t.Errorf("%s: total %d, want a positive size", usage.Mount, usage.Total)
		}
		if usage.Mount != "/" && isVirtualMount(MountRecord{Mount: usage.Mount, FsType: usage.FsType}) {
			t.Errorf("a virtual mount was offered: %+v", usage)
		}
		if usage.Mount == "/" {
			sawRoot = true
		}
	}
	if !sawRoot {
		t.Errorf("the root filesystem is not offered")
	}

	for i := 1; i < len(usages); i++ {
		if usages[i-1].Mount >= usages[i].Mount {
			t.Errorf("not sorted by mount point: %q before %q", usages[i-1].Mount, usages[i].Mount)
		}
	}
}

func TestVirtualMount(t *testing.T) {
	cases := []struct {
		record MountRecord
		want   bool
	}{
		{MountRecord{Mount: "/proc", FsType: "proc"}, true},
		{MountRecord{Mount: "/dev/shm", FsType: "tmpfs"}, true},
		{MountRecord{Mount: "/tmp/.mount_App123", FsType: "fuse.App"}, true},
		{MountRecord{Mount: "/storage", FsType: "ext4"}, false},
		{MountRecord{Mount: "/mnt/nas", FsType: "nfs4"}, false},
	}
	for _, c := range cases {
		if got := isVirtualMount(c.record); got != c.want {
			t.Errorf("%s (%s): got %v, want %v", c.record.Mount, c.record.FsType, got, c.want)
		}
	}
}
