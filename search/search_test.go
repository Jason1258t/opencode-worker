package search_test

import (
	"errors"
	"reflect"
	"strings"
	"testing"
	"unicode/utf8"

	"forge.local/search"
)

func TestNormalizeAndGroupAcrossQueries(t *testing.T) {
	const first = "https://WWW.Example.org:443/doc?id=1#section"
	in := []search.Result{
		{URL: " " + first + " ", Title: "  Первая\u00a0  <b>ссылка</b> ", Snippet: "line\n\t2 &amp; 3\u202e\x00", Engine: "  wiki  "},
		{URL: "https://www.example.org/doc?id=1#other", Title: "duplicate"},
		{URL: "https://example.org/doc?id=2"},
		{URL: "http://other.test"},
		{URL: "http://OTHER.test:80/"},
		{URL: "https://www.example.org/doc?id=3"},
	}
	all, err := search.Normalize(in, 10, 0)
	if err != nil || len(all) != 4 {
		t.Fatalf("got %+v, %v", all, err)
	}
	if all[0] != (search.Result{URL: first, Title: "Первая ссылка", Snippet: "line 2 & 3", Engine: "wiki"}) {
		t.Fatalf("failed to preserve attribution: %+v", all[0])
	}
	want := []search.Source{
		{Domain: "example.org", Links: []string{first, in[2].URL, in[5].URL}},
		{Domain: "other.test", Links: []string{in[3].URL}},
	}
	if got := search.GroupSources(in); !reflect.DeepEqual(got, want) {
		t.Fatalf("sources: %+v", got)
	}
	limited, err := search.Normalize(in, 2, 1)
	if err != nil || !reflect.DeepEqual(limited, []search.Result{all[0], all[2]}) {
		t.Fatal(limited, err)
	}
	if in[0].URL == first {
		t.Fatal("modified original result")
	}
}

func TestRejectUnsafeURLs(t *testing.T) {
	var in []search.Result
	for _, raw := range []string{
		"", "/relative", "//example.org", "file:///tmp/file", "javascript:alert(1)", "data:text/html,test",
		"https://user:password@example.org/", "https://@example.org/", "http://example.org:0", "http://example.org:65536",
		"https://user.example\\@other.example", "https://example.org/\x00", "https://a.example/\u202eexe",
		"http://localhost", "http://service.local", "http://10.0.0.1", "http://192.168.3.8", "http://100.64.0.1",
		"http://127.1", "http://169.254.169.254/", "http://[::1]/", "http://[::ffff:127.0.0.1]/", "http://[fd00::4]/",
		"https://a.test/p?access_token=hidden", "https://a.test/p#id_token=hidden",
		"https://a.test/p?%61pi_key=hidden", "https://a.test/p?X-Amz-Signature=hidden",
		"https://example.org/" + strings.Repeat("a", search.MaxURLBytes),
	} {
		in = append(in, search.Result{URL: raw})
	}
	got, err := search.Normalize(in, 10, 0)
	if err != nil || len(got) != 0 || len(search.GroupSources(in)) != 0 {
		t.Fatal(got, err)
	}
}

func TestUnicodeAndLimits(t *testing.T) {
	long := strings.Repeat("界", 1100)
	got, err := search.Normalize([]search.Result{{URL: "https://site.test", Title: long, Snippet: long, Engine: long}}, 1, 0)
	if err != nil || len(got) != 1 {
		t.Fatal(got, err)
	}
	for s, n := range map[string]int{got[0].Title: 240, got[0].Snippet: 1024, got[0].Engine: 64} {
		if !utf8.ValidString(s) || utf8.RuneCountInString(s) != n {
			t.Fatalf("wrong length, expected %d runes", n)
		}
	}
	for _, limits := range [][2]int{{0, 0}, {search.MaxResults + 1, 0}, {1, -1}} {
		if _, err := search.Normalize(nil, limits[0], limits[1]); !errors.Is(err, search.ErrLimit) {
			t.Fatal(limits, err)
		}
	}
}
