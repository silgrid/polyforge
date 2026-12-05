//go:build aihub_testsql

package main

import "github.com/silgrid/polyforge/internal/aihub"

// A build with the aihub_testsql tag is hub B of the built-in AIHub's
// data-safety round trip: one test migration version more than the default
// build (internal/aihub/testsql.go). Never a release build.
func init() { aihub.UseTestSQLVersion() }
