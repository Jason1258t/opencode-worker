//go:build !linux

package main

func adoptSandboxHelpers() error   { return nil }
func collectSandboxHelpers() error { return nil }
