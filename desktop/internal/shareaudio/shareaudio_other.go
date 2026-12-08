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
