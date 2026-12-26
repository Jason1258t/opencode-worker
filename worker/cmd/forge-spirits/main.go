package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	fs "forge.local/worker"
	"forge.local/worker/config"
	"github.com/spf13/cobra"
)

type options struct {
	file, output, attempt string
	machine, follow       bool
	request               fs.Request
	exit                  int
}

func (o *options) print(r reply) {
	o.exit = r.exit()
	if o.machine {
		json.NewEncoder(os.Stdout).Encode(r)
		return
	}
	if r.Key != "" {
		fmt.Fprintln(os.Stderr, "key", r.Key)
	}
	if r.CommandID != "" {
		fmt.Fprintln(os.Stderr, "commandId", r.CommandID)
	}
	if !r.OK {
		fmt.Fprintln(os.Stderr, r.Error.Message)
		return
	}
	var buf bytes.Buffer
	json.Indent(&buf, r.Data, "", "  ")
	fmt.Println(buf.String())
}
func (o *options) run(cmd *cobra.Command, args []string) {
	q := o.request
	q.Op = strings.TrimPrefix(cmd.CommandPath(), "forge-spirits ")
	q.Version = 1
	q.Args = args
	if q.Op == "attempt resolve" {
		q.Args, q.Key = args[:1], args[1]
	}
	if q.Op == "logs" {
		q.Args = []string{o.attempt}
	}
	if cmd.Flags().Lookup("key") != nil && q.Key == "" {
		q.Key = rand.Text()
	}
	path, e := config.Path(o.file)
	fail := func(e error) { o.print(response(q, nil, fmt.Errorf("%w: %v", fs.ErrConfig, e))) }
	if e != nil {
		fail(e)
		return
	}
	if q.Op == "init" {
		if e = config.Init(path); e != nil {
			fail(e)
			return
		}
		o.print(response(q, fs.Object{"config": path}, nil))
		return
	}
	c, e := config.Load(path)
	if e != nil {
		fail(e)
		return
	}
	q.WorkerID = c.Worker.ID
	switch q.Op {
	case "config validate":
		o.print(response(q, fs.Object{"config": path, "valid": true}, nil))
		return
	case "config doctor":
		if _, _, e = c.Doctor(false); e != nil {
			fail(e)
			return
		}
		o.print(response(q, c.Registry(), nil))
		return
	case "serve":
		e = serve(cmd.Context(), c)
		if e != nil && !o.machine {
			fmt.Fprintln(os.Stderr, e)
		}
		o.print(response(q, fs.Object{"stopped": true}, e))
		return
	case "project init":
		if q.Root == "" {
			fail(errors.New("--root is required"))
			return
		}
		q.Root, e = filepath.Abs(q.Root)
		if e != nil {
			fail(e)
			return
		}
	case "task queue", "task delete", "task edit":
		if q.Revision == 0 {
			fail(errors.New("--revision must be positive"))
			return
		}
	}
	var prev []byte
	for {
		r := call(cmd.Context(), c, q)
		if q.Op == "artifact get" && r.OK {
			r = download(q, r, o.output)
		}
		if !r.OK || !bytes.Equal(prev, r.Data) {
			o.print(r)
			prev = r.Data
		}
		if !o.follow || !r.OK {
			return
		}
		select {
		case <-cmd.Context().Done():
			return
		case <-time.After(150 * time.Millisecond):
		}
	}
}
func download(q fs.Request, r reply, path string) reply {
	var f fs.File
	if json.Unmarshal(r.Data, &f) != nil || f.Meta.ArtifactID != q.Args[0] || int64(len(f.Data)) != f.Meta.SizeBytes || fmt.Sprintf("%x", sha256.Sum256(f.Data)) != f.Meta.SHA256 {
		return response(q, nil, errors.New("artifact integrity"))
	}
	out, e := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if e != nil {
		return response(q, nil, e)
	}
	_, e = out.Write(f.Data)
	e = errors.Join(e, out.Close())
	if e != nil {
		os.Remove(path)
	}
	return response(q, fs.Object{"output": path, "sha256": f.Meta.SHA256, "sizeBytes": len(f.Data)}, e)
}
func (o *options) root() *cobra.Command {
	root := &cobra.Command{Use: "forge-spirits", Short: "Autonomous Worker", SilenceErrors: true, SilenceUsage: true}
	root.CompletionOptions.DisableDefaultCmd = true
	root.PersistentFlags().StringVar(&o.file, "config", "", "YAML profile (overrides FS_CONFIG)")
	root.PersistentFlags().BoolVar(&o.machine, "json", false, "JSON output, NDJSON for --follow")
	groups := map[string]*cobra.Command{}
	for _, spec := range []struct {
		use, help string
		write     bool
	}{
		{"init", "Create a private profile if absent", true}, {"config validate", "Validate YAML and paths offline", false}, {"config doctor", "Check driver and credential availability offline", false},
		{"serve", "Run in foreground", false}, {"status", "Show epoch, pause, channels and capacity", false}, {"module list", "Show module registry", false},
		{"pause", "Stop new assignments", true}, {"resume", "Allow new assignments", true}, {"command show ID", "Read command outcome", false},
		{"project init ID", "Register an existing directory", true}, {"project list", "List projects", false},
		{"task create PROJECT", "Create a pending task", true}, {"task edit PROJECT TASK", "Replace all task fields", true}, {"task list PROJECT", "List cards", false}, {"task show PROJECT TASK", "Show one card", false}, {"task delete PROJECT TASK", "Delete an unreferenced task", true}, {"task queue PROJECT TASK", "Enqueue a revision", true},
		{"attempt list PROJECT TASK", "Show recorded attempts", false}, {"attempt cancel ID", "Request cancellation of this attempt", true},
		{"attempt inspect ID", "Inspect a stopped Git attempt on a paused worker after lease expiry", false},
		{"attempt resolve ID PROOF", "Fail an inspected attempt and retain its workspace", false},
		{"delivery pending PROJECT", "List verified patches still waiting for delivery (read-only snapshot)", false},
		{"session tail ID", "Read current session tail", false}, {"logs", "Read attempt log", false}, {"report show ID", "Show verification and receipts", false}, {"artifact get ID", "Download without overwriting", true}, {"stop", "Stop this daemon", true},
	} {
		words := strings.Fields(spec.use)
		parent := root
		if len(words) > 1 && words[1] == strings.ToLower(words[1]) {
			name := words[0]
			if groups[name] == nil {
				groups[name] = &cobra.Command{Use: name}
				root.AddCommand(groups[name])
			}
			parent = groups[name]
			words = words[1:]
		}
		cmd := &cobra.Command{Use: strings.Join(words, " "), Short: spec.help, Args: cobra.ExactArgs(len(words) - 1), Run: o.run}
		parent.AddCommand(cmd)
		f := cmd.Flags()
		if spec.write {
			f.StringVar(&o.request.Key, "key", "", "Idempotency key (generated by default)")
		}
		if strings.HasPrefix(spec.use, "task ") {
			switch words[0] {
			case "create", "edit":
				f.StringVar(&o.request.Fields.Title, "title", "", "Task title")
				cmd.MarkFlagRequired("title")
				f.StringVar(&o.request.Fields.Description, "description", "", "Task description")
				f.StringArrayVar(&o.request.Fields.Criteria, "criterion", nil, "Acceptance criterion (repeatable)")
				f.StringArrayVar(&o.request.Fields.DependsOn, "depends-on", nil, "Prerequisite task ID (repeatable)")
			}
			if words[0] == "edit" || words[0] == "delete" || words[0] == "queue" {
				f.Uint64Var(&o.request.Revision, "revision", 0, "Expected task revision")
				cmd.MarkFlagRequired("revision")
			}
		}
		switch spec.use {
		case "attempt resolve ID PROOF":
			f.BoolVar(&o.request.Stopped, "confirm-stopped", false, "I checked that the tool and all its descendants have stopped")
			f.BoolVar(&o.request.EffectsChecked, "confirm-effects", false, "I reconciled external effects and no delivery or other action is uncertain")
			cmd.MarkFlagRequired("confirm-stopped")
			cmd.MarkFlagRequired("confirm-effects")
		case "delivery pending PROJECT":
			cmd.Example = "  forge-spirits --json delivery pending site"
			cmd.Long = "Read verified Git patches awaiting delivery for the configured project. " +
				"Each result identifies one attempt, package, artifact, base commit, delivery profile and deadline. " +
				"Recheck the original attempt and delivery order before publishing. This command grants no permissions."
		case "project init ID":
			f.StringVar(&o.request.Root, "root", "", "Existing project directory")
			cmd.MarkFlagRequired("root")
		case "artifact get ID":
			f.StringVar(&o.output, "output", "", "New file path")
			cmd.MarkFlagRequired("output")
		case "logs":
			f.StringVar(&o.attempt, "attempt", "", "Attempt ID")
			cmd.MarkFlagRequired("attempt")
			fallthrough
		case "session tail ID":
			f.BoolVar(&o.follow, "follow", false, "Watch changes until interrupted")
		}
	}
	return root
}
func main() {
	syscall.Umask(0077)
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	var o options
	if err := o.root().ExecuteContext(ctx); err != nil {
		for _, a := range os.Args {
			if a == "--json" {
				o.machine = true
			}
		}
		o.print(response(o.request, nil, fmt.Errorf("%w: %v", fs.ErrInvalid, err)))
	}
	cancel()
	os.Exit(o.exit)
}
