package main

import "testing"

// The mask the app compiles in shared/selectMask.ts has to mean the same thing
// on a host: a search that finds one set of names locally must find the same set
// remotely. These cases are the shared parser's rules — `*`, `?`, a class with
// either negation, a literal dot, and an unterminated class as a literal.
func TestCompileGlob(t *testing.T) {
	cases := []struct {
		mask          string
		caseSensitive bool
		name          string
		want          bool
	}{
		{"*.txt", false, "notes.txt", true},
		{"*.txt", false, "notes.md", false},
		{"*.TXT", false, "notes.txt", true},
		{"*.TXT", true, "notes.txt", false},
		{"notes-0[01].log", false, "notes-01.log", true},
		{"notes-0[01].log", false, "notes-02.log", false},
		{"[!a]*", false, "beta", true},
		{"[!a]*", false, "alpha", false},
		{"[^a]*", false, "beta", true},
		{"[^a]*", false, "alpha", false},
		{"a?c", false, "abc", true},
		{"a?c", false, "ac", false},
		{"a.b", false, "a.b", true},
		{"a.b", false, "axb", false},
		{"a[c-e]f", false, "adf", true},
		{"a[c-e]f", false, "abf", false},
		{"[", false, "[", true},
		{"[", false, "a", false},
		{"", false, "", true},
		{"", false, "a", false},
	}
	for _, test := range cases {
		matcher := compileGlob(test.mask, test.caseSensitive)
		if got := matcher(test.name); got != test.want {
			t.Errorf("mask %q on %q: got %v, want %v", test.mask, test.name, got, test.want)
		}
	}
}

func TestFindMatcherSubstring(t *testing.T) {
	cases := []struct {
		mask          string
		caseSensitive bool
		name          string
		want          bool
	}{
		{"needle", false, "A NEEDLE HERE", true},
		{"needle", true, "A NEEDLE HERE", false},
		{"", false, "anything", true},
		{"", true, "anything", true},
		{"x", false, "anything", false},
	}
	for _, test := range cases {
		matcher := findMatcher(Request{Mask: test.mask, Patterns: false, CaseSensitive: test.caseSensitive})
		if got := matcher(test.name); got != test.want {
			t.Errorf("substring %q on %q: got %v, want %v", test.mask, test.name, got, test.want)
		}
	}
}
