package runner

import "context"

// Stage marks a boundary in the trusted runner. No command, output, task or
// provider data crosses this hook.
type Stage uint8

const (
	Checkout Stage = iota
	Harness
	Package
	Verify
	StageCount
)

type progressKey struct{}

func WithProgress(ctx context.Context, observe func(Stage)) context.Context {
	return context.WithValue(ctx, progressKey{}, observe)
}

func observed(ctx context.Context, stage Stage) {
	if observe, _ := ctx.Value(progressKey{}).(func(Stage)); observe != nil && ctx.Err() == nil {
		observe(stage)
	}
}
