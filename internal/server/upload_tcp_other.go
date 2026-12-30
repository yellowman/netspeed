//go:build !linux && ((!openbsd && !freebsd) || !cgo)

package server

func socketTCP(uintptr) *tcpSample { return nil }
