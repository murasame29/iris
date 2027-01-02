package authz

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/murasame29/iris/controlplane/internal/api"
)

const sha = "0123456789abcdef0123456789abcdef01234567"

func stub(t *testing.T, pull bool, commitStatus int) *GitHub {
	t.Helper()
	mux := http.NewServeMux()
	mux.HandleFunc("/user", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer good" {
			w.WriteHeader(401)
			return
		}
		_, _ = w.Write([]byte(`{"id":1001,"login":"x"}`))
	})
	mux.HandleFunc("/repos/acme/app", func(w http.ResponseWriter, r *http.Request) {
		if pull {
			_, _ = w.Write([]byte(`{"permissions":{"pull":true}}`))
			return
		}
		_, _ = w.Write([]byte(`{"permissions":{"pull":false}}`))
	})
	mux.HandleFunc("/repos/acme/app/commits/"+sha, func(w http.ResponseWriter, r *http.Request) {
		if commitStatus != 200 {
			w.WriteHeader(commitStatus)
			return
		}
		_, _ = w.Write([]byte(`{"sha":"` + sha + `"}`))
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	return &GitHub{BaseURL: srv.URL}
}

func TestAuthenticate(t *testing.T) {
	g := stub(t, true, 200)
	req := httptest.NewRequest("GET", "/", nil)
	req.Header.Set("Authorization", "Bearer good")
	id, ok, err := g.Authenticate(req)
	if err != nil || !ok || id.Actor != "1001" || id.Token != "good" {
		t.Fatalf("got %+v %v %v", id, ok, err)
	}
	req.Header.Set("Authorization", "Bearer revoked")
	if _, ok, err := g.Authenticate(req); ok || err != nil {
		t.Fatalf("失効したトークンは未認証: %v %v", ok, err)
	}
	req.Header.Del("Authorization")
	if _, ok, _ := g.Authenticate(req); ok {
		t.Fatal("トークンなしは未認証")
	}
}

func TestAuthorizeReadPermission(t *testing.T) {
	check := api.Check{Identity: api.Identity{Token: "good"}, Operation: api.OpGetRun, Repository: "acme/app"}
	if ok, err := stub(t, true, 200).Authorize(context.Background(), check); !ok || err != nil {
		t.Fatalf("読めるのに拒否: %v %v", ok, err)
	}
	if ok, err := stub(t, false, 200).Authorize(context.Background(), check); ok || err != nil {
		t.Fatalf("pull 権限がないのに許可: %v %v", ok, err)
	}
	gone := &GitHub{BaseURL: "http://127.0.0.1:1"}
	if ok, err := gone.Authorize(context.Background(), check); ok || err == nil {
		t.Fatalf("照会に失敗したら拒否してエラーを返す: %v %v", ok, err)
	}
}

func TestCreateRunRequiresExistingBaseCommit(t *testing.T) {
	check := api.Check{Identity: api.Identity{Token: "good"}, Operation: api.OpCreateRun, Repository: "acme/app", BaseSHA: sha}
	if ok, err := stub(t, true, 200).Authorize(context.Background(), check); !ok || err != nil {
		t.Fatalf("存在する SHA: %v %v", ok, err)
	}
	if ok, err := stub(t, true, 404).Authorize(context.Background(), check); ok || err != nil {
		t.Fatalf("存在しない SHA は拒否: %v %v", ok, err)
	}
	if ok, err := stub(t, true, 500).Authorize(context.Background(), check); ok || err == nil {
		t.Fatalf("GitHub の障害は拒否してエラー: %v %v", ok, err)
	}
}
