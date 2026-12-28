package core

// carries: internal/aihub/core/store.go, internal/aihub/core/upgrade_v023_test.go, internal/aihub/core/export_test.go

// The internal upgrade-test helpers, exported to package core_test: only the
// external test package can use the real memory.Store, as memory imports core
// and an internal test file would cycle.

const W107SQLVer = w107SQLVer

var W107V022ShapeDB = w107V022ShapeDB

var ApplySQLText = applySQLText

var LoadSQLFileOf = loadSQLFileOf
