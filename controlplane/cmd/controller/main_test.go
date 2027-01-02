package main

import (
	"reflect"
	"testing"
)

func TestSplitList(t *testing.T) {
	cases := map[string][]string{
		"":                  nil,
		" , ":               nil,
		"add.js":            {"add.js"},
		"a.js, src/ ,,b.js": {"a.js", "src/", "b.js"},
	}
	for in, want := range cases {
		if got := splitList(in); !reflect.DeepEqual(got, want) {
			t.Errorf("splitList(%q) = %v, want %v", in, got, want)
		}
	}
}
