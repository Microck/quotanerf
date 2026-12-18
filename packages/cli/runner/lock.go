package main

import (
	"bufio"
	"fmt"
	"os"
	"path/filepath"
)

// Keep the inode in place. Closing its handle (including on process death)
// releases the lock without a stale-file timeout or an unlink race.
func trySyncLock(data string) (*os.File, error) {
	if err := os.MkdirAll(data, 0700); err != nil {
		return nil, err
	}
	path := filepath.Join(data, "sync.lock")
	if err := safePath(path); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		return nil, err
	}
	if ok, err := lockFile(f); !ok {
		f.Close()
		return nil, err
	}
	return f, nil
}

// The CLI owns the write end of stdin. EOF releases the lock even if Node crashes.
func holdSyncLock(data string) error {
	lock, err := trySyncLock(data)
	if err != nil {
		return err
	}
	if lock == nil {
		_, err = fmt.Print("0")
		return err
	}
	defer lock.Close()
	if _, err := fmt.Print("1"); err != nil {
		return err
	}
	input := bufio.NewScanner(os.Stdin)
	for input.Scan() {
		if input.Text() != "ping" {
			return fmt.Errorf("invalid lock request")
		}
		if _, err := fmt.Print("1"); err != nil {
			return err
		}
	}
	return input.Err()
}
