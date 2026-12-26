//go:build !linux

package sandboxchildren

func Adopt() error   { return nil }
func Collect() error { return nil }
