package main

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"github.com/silgrid/polyforge/internal/aihub/git"
	"github.com/silgrid/polyforge/internal/aihub/server"
)

func must[T any](value T, err error) T {
	if err != nil {
		panic(err)
	}
	return value
}

func main() {
	dir := os.Args[1]
	db := must(core.Open(dir))
	defer db.Close()
	admin := core.NewAdminManager(db)
	user := must(admin.CreateUser("solo", "solo@example.com", "admin", "human"))
	key := must(admin.CreateAPIKey(user.ID, "test", ""))
	must(admin.CreateProject(core.CreateProjectRequest{Name: "alpha"}, user.ID))
	srv := server.New(db, dir, must(git.NewManager(dir, core.NewOwnerManager(db))))
	// Both stations belong to the same human; keep the test identity inside the fixture.
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r.Header.Set("Authorization", "Bearer "+key.Plain)
		srv.ServeHTTP(w, r)
	}))
	defer hub.Close()
	fmt.Println(hub.URL, user.ID)
	io.Copy(io.Discard, os.Stdin)
}
