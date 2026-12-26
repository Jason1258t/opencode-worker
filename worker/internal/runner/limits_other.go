//go:build !linux

package runner

import "os"

func delegation() (string, error)          { return "", errLimits }
func createGroup(Limits) (*os.File, error) { return nil, errLimits }
func groupFailed(*os.File) bool            { return true }
