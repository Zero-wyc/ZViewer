//go:build !windows || !amd64

package shareaudio

import (
	"context"
	"errors"
)

// Capture is available only in the Windows desktop build.
func Capture(ctx context.Context, mode string, pid uint32, pids []uint32, ready func(), emit func([]byte)) error {
	return errors.New("WASAPI process loopback capture requires Windows amd64")
}

// ResolveNames 在没有 WASAPI 进程回环能力的平台上不解析任何程序名。
func ResolveNames(names []string) []uint32 { return nil }
