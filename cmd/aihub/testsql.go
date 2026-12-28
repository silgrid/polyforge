//go:build aihub_testsql

package main

import "github.com/silgrid/polyforge/internal/aihub"

func init() { aihub.UseTestSQLVersion() }
