package main

import (
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"syscall"

	worker "forge.local/worker"
	"forge.local/worker/lifecycle"
	"github.com/spf13/cobra"
)

func command() *cobra.Command {
	var profile, key, unit string
	root := &cobra.Command{
		Use: "forge-lifecycle", Short: "Maintain a local Worker profile (JSON output)",
		SilenceUsage: true, SilenceErrors: true,
	}
	root.CompletionOptions.DisableDefaultCmd = true
	root.PersistentFlags().StringVar(&profile, "config", "", "explicit Worker YAML (required)")
	module := &cobra.Command{Use: "module", Short: "Manage external module declarations"}
	service := &cobra.Command{Use: "service", Short: "Update a running systemd user service"}
	service.PersistentFlags().StringVar(&unit, "unit", "", "explicit systemd user service name")
	var observe bool
	inspect := &cobra.Command{
		Use: "inspect-idle", Short: "Check a stopped local Worker before group maintenance", Args: cobra.NoArgs,
		RunE: func(cmd *cobra.Command, args []string) error {
			state, err := lifecycle.InspectIdle(cmd.Context(), profile, observe)
			if err != nil {
				return err
			}
			return json.NewEncoder(cmd.OutOrStdout()).Encode(map[string]any{"version": 1, "ok": true, "data": state})
		},
	}
	inspect.Flags().BoolVar(&observe, "observe", false, "read pause count on a running Worker, without authorizing a switch")
	root.AddCommand(module, service, inspect)
	for _, spec := range []struct {
		parent    *cobra.Command
		use, help string
	}{
		{service, "update BUNDLE", "Pause, stop, update and health-check a running Worker"},
		{service, "recover", "Reconcile an unfinished service update"},
		{service, "status", "Read the latest maintenance journal"},
		{root, "init BUNDLE", "Install first signed release and pin its trusted public key"},
		{root, "check BUNDLE", "Check upgrade without installing or executing it"},
		{root, "apply BUNDLE", "Verify, stage, probe and activate a newer release"},
		{root, "rollback CURRENT_VERSION", "Revalidate and restore the previous release"},
		{root, "status", "Verify installed release and show pause and modules"},
		{module, "list", "List registered modules and Worker identity"},
		{module, "add FILE", "Register a compatible module descriptor"},
		{module, "remove ID", "Remove a module declaration"},
	} {
		cmd := &cobra.Command{Use: spec.use, Short: spec.help, Args: cobra.ExactArgs(len(strings.Fields(spec.use)) - 1),
			RunE: func(cmd *cobra.Command, args []string) error {
				if profile == "" {
					return errors.New("--config is required")
				}
				q := lifecycle.Request{Config: profile, Action: cmd.Name()}
				if len(args) > 0 {
					q.Argument = args[0]
				}
				if cmd.Parent() == service {
					if unit == "" {
						return errors.New("--unit is required")
					}
					journal, err := lifecycle.Manage(cmd.Context(), profile, lifecycle.SystemdUser(unit), q.Action, q.Argument)
					if err != nil {
						return err
					}
					return json.NewEncoder(cmd.OutOrStdout()).Encode(map[string]any{"version": 1, "ok": true, "data": journal})
				}
				if cmd.Name() == "init" {
					public, err := base64.StdEncoding.Strict().DecodeString(key)
					if err != nil || len(public) != ed25519.PublicKeySize {
						return errors.New("--public-key requires a base64 Ed25519 public key")
					}
					q.TrustKey = public
				}
				status, err := lifecycle.Run(cmd.Context(), q)
				if err != nil {
					return err
				}
				return json.NewEncoder(cmd.OutOrStdout()).Encode(map[string]any{"version": 1, "ok": true, "data": status})
			},
		}
		if cmd.Name() == "init" {
			cmd.Flags().StringVar(&key, "public-key", "", "independently trusted base64 Ed25519 public key")
		}
		spec.parent.AddCommand(cmd)
	}
	return root
}

func execute() int {
	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()
	err := command().ExecuteContext(ctx)
	if err == nil {
		return 0
	}
	code, exit := "rejected", 1
	switch {
	case errors.Is(err, lifecycle.ErrUncertain):
		code, exit = "outcome_unknown", 6
	case errors.Is(err, worker.ErrBusy), errors.Is(err, lifecycle.ErrActive):
		code, exit = "busy", 5
	case errors.Is(err, worker.ErrForbidden), errors.Is(err, os.ErrPermission):
		code, exit = "forbidden", 4
	}
	out, _ := json.Marshal(map[string]any{"version": 1, "ok": false, "error": map[string]any{"code": code, "message": err.Error(), "retryable": false}})
	fmt.Println(string(out))
	return exit
}

func main() { os.Exit(execute()) }
