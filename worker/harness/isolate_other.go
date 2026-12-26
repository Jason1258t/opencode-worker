//go:build !linux && !darwin

package harness

import (
	"context"
	"errors"
	"os/exec"
)

func (Config) isolateCLI(context.Context, *exec.Cmd, string) (func(), error) {
	return nil, errors.New("harness system isolation requires Linux or macOS")
}
