//go:build !unix

package gateway

// Fail closed where file ownership cannot be checked.
func privateKey(string) string { return "" }
