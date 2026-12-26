// Local owner only. Snapshots include all projects' private memory.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"forge.local/worker/office"
)

func main() {
	if e := run(); e != nil {
		fmt.Fprintln(os.Stderr, e)
		os.Exit(1)
	}
}
func run() error {
	from := flag.String("from", "", "private office or snapshot directory")
	to := flag.String("to", "", "new private directory to create")
	sha := flag.String("reviewed", "", "externally recorded snapshot SHA-256 after manual reconciliation")
	evidence := flag.String("evidence", "", "external reconciliation receipt ID")
	flag.Parse()
	if flag.NArg() != 1 || *from == "" {
		return errors.New("usage: forge-office-backup -from DIR [-to NEW] [-reviewed SHA256 -evidence RECEIPT] backup|verify|restore")
	}
	fmt.Fprintln(os.Stderr, "Снимок содержит приватную память всех проектов. Внешние действия, политики и файлы не входят в SQLite. Перед восстановлением остановите старый офис и сверьте квитанции, включая действия после снимка. Не повторяйте ордера без проверки.")
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	var r office.BackupReport
	var e error
	switch flag.Arg(0) {
	case "backup":
		r, e = office.Backup(ctx, *from, *to)
	case "verify":
		r, e = office.VerifyBackup(ctx, *from)
	case "restore":
		r, e = office.Restore(ctx, *from, *to, *sha, *evidence)
	default:
		return errors.New("expected backup, verify or restore")
	}
	if e != nil {
		return e
	}
	return json.NewEncoder(os.Stdout).Encode(r)
}
