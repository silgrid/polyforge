package server

// A statement-counting driver around the sqlite driver, so query cost is asserted by
// counts, never by timing.

import (
	"database/sql"
	"database/sql/driver"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/silgrid/polyforge/internal/aihub/core"
	"modernc.org/sqlite"
)

// stmtCounts is process-wide: the package's server tests run serialized.
type stmtCounts struct {
	mu         sync.Mutex
	statements []string
}

var counts = &stmtCounts{}

func (c *stmtCounts) reset() {
	c.mu.Lock()
	c.statements = nil
	c.mu.Unlock()
}

func (c *stmtCounts) snapshot() (total, membership int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for _, q := range c.statements {
		if strings.Contains(q, "project_members") {
			membership++
		}
	}
	return len(c.statements), membership
}

// having counts the recorded statements that contain substr.
func (c *stmtCounts) having(substr string) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	n := 0
	for _, q := range c.statements {
		if strings.Contains(q, substr) {
			n++
		}
	}
	return n
}

// countingDriver's zero Driver equals the production "sqlite" one: this repository
// registers no custom function or collation.
type countingDriver struct{ inner driver.Driver }

func (d countingDriver) Open(name string) (driver.Conn, error) {
	conn, err := d.inner.Open(name)
	if err != nil {
		return nil, err
	}
	return &countingConn{Conn: conn}, nil
}

// countingConn forwards the base driver.Conn interface only, so database/sql prepares
// every Exec and Query, which is what gets counted.
type countingConn struct{ driver.Conn }

func (c *countingConn) Prepare(query string) (driver.Stmt, error) {
	counts.mu.Lock()
	counts.statements = append(counts.statements, query)
	counts.mu.Unlock()
	return c.Conn.Prepare(query)
}

func init() {
	sql.Register("sqlite-stmtcount", countingDriver{inner: &sqlite.Driver{}})
}

// newCountingSrvEnv installs the schema with the production driver, then reopens the
// data dir through the counter with core.Open's DSN pragmas.
func newCountingSrvEnv(t *testing.T) *srvEnv {
	t.Helper()
	dataDir := t.TempDir()
	seed, err := core.Open(dataDir)
	if err != nil {
		t.Fatalf("open seed db: %v", err)
	}
	if err := seed.Close(); err != nil {
		t.Fatalf("close seed db: %v", err)
	}
	dsn := "file:" + filepath.Join(dataDir, "aihub.db") +
		"?_pragma=journal_mode(WAL)&_pragma=foreign_keys(1)&_pragma=busy_timeout(5000)&_pragma=synchronous(FULL)"
	sqlDB, err := sql.Open("sqlite-stmtcount", dsn)
	if err != nil {
		t.Fatalf("open counting db: %v", err)
	}
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = sqlDB.Close() })
	db := &core.DB{DB: sqlDB}
	env := newSrvEnvWithDB(t, dataDir, db)
	counts.reset()
	return env
}
