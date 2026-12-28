//go:build aihub_testsql

package main

import "github.com/silgrid/polyforge/internal/aihub"

// This tag's build embeds one test migration version more than the default one, for the data-safety round trip. Never a release build.
func init() { aihub.UseTestSQLVersion() }
