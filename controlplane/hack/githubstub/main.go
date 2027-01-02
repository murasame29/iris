// githubstub は GitHub API の最小の代役。検証専用で、実際の GitHub には接続しない。
// /admin/revoke と /admin/grant で、リポジトリの読み取り権限を切り替える。
package main

import (
	"flag"
	"log"
	"net/http"
	"sync/atomic"
)

func main() {
	listen := flag.String("listen", "127.0.0.1:18080", "listen address")
	sha := flag.String("sha", "", "the only commit that exists")
	flag.Parse()

	var revoked atomic.Bool
	mux := http.NewServeMux()
	mux.HandleFunc("/user", func(w http.ResponseWriter, r *http.Request) {
		switch r.Header.Get("Authorization") {
		case "Bearer owner":
			_, _ = w.Write([]byte(`{"id":1001,"login":"owner"}`))
		case "Bearer other":
			_, _ = w.Write([]byte(`{"id":2002,"login":"other"}`))
		default:
			w.WriteHeader(http.StatusUnauthorized)
		}
	})
	mux.HandleFunc("/repos/acme/app", func(w http.ResponseWriter, r *http.Request) {
		if revoked.Load() {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		_, _ = w.Write([]byte(`{"permissions":{"pull":true}}`))
	})
	mux.HandleFunc("/repos/acme/app/commits/{sha}", func(w http.ResponseWriter, r *http.Request) {
		if revoked.Load() || r.PathValue("sha") != *sha {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		_, _ = w.Write([]byte(`{"sha":"` + *sha + `"}`))
	})
	mux.HandleFunc("/admin/revoke", func(w http.ResponseWriter, r *http.Request) { revoked.Store(true) })
	mux.HandleFunc("/admin/grant", func(w http.ResponseWriter, r *http.Request) { revoked.Store(false) })
	log.Fatal(http.ListenAndServe(*listen, mux))
}
