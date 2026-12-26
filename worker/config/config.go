// Package config parses profiles without touching the network or opening stores.
package config

import (
	"bytes"
	"crypto/tls"
	"crypto/x509"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"forge.local/worker/delivery"
	"forge.local/worker/internal/runner"
	"forge.local/worker/strictjson"
	schema "github.com/santhosh-tekuri/jsonschema/v6"
	"github.com/santhosh-tekuri/jsonschema/v6/kind"
	"go.yaml.in/yaml/v3"
)

//go:embed config.schema.json
var spec []byte

//go:embed local.yaml
var defaults []byte

type Config struct {
	Worker struct {
		ID, DataDir     string
		MaxContractors  int
		InitiallyPaused bool
		Admission       *Admission
		AttemptLimits   *AttemptLimits
	}
	Tasks     struct{ Driver, Path, DSNRef string }
	History   struct{ Driver, Path string }
	Artifacts struct{ Driver, Directory, Endpoint, AccessRef, Bucket string }
	Backend   *Backend
	Modules   []struct {
		ID, ConfigFile string
		Enabled        bool
	}
}

// AttemptLimits describes operator-owned process and workspace limits.
type AttemptLimits = runner.Limits

// Admission applies to new Git Contractor claims on this machine.
type Admission struct {
	MinFreeMiB                 int
	MaxStateMiB, MaxHistoryMiB int
	PSI                        *Pressure
}

// Pressure holds exclusive upper bounds for Linux PSI some avg10 (percent).
type Pressure struct{ CPU, Memory, IO int }

type Backend struct{ GRPC, Events, CAFile, CertFile, KeyRef string }
type Demo struct {
	Version               int
	DurationMS            int
	Fail, UnknownDelivery bool
}
type Execution struct {
	ProjectsDir string
	Demo
	Contractor *runner.Profile
	Delivery   *delivery.Gate
}
type Module struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Version string `json:"version"`
	Health  string `json:"health"`
	Detail  string `json:"detail"`
}

func (c Config) DemoEnabled() bool {
	if os.Getenv("FS_PROJECTS_DIR") != "" {
		return false
	}
	for _, m := range c.Modules {
		if m.ID == "demo" {
			return m.Enabled
		}
	}
	return false
}
func (c Config) Registry() []Module {
	modules := []Module{
		{"tasks", c.Tasks.Driver, "1", "ready", "TaskService · catalog, editor, execution"},
		{"history", c.History.Driver, "1", "ready", "LogStorage, SessionStorage, TaskReports · private"},
		{"artifacts", c.Artifacts.Driver, "1", "ready", "BlobStore · private, immutable"},
		{"demo", "Synthetic Contractor", "1", "ready", "Trusted fixture only · no shell, models or project code"},
	}
	if os.Getenv("FS_PROJECTS_DIR") != "" {
		modules[3] = Module{"contractor", "Git Contractor", "1", "ready", "Per-project profiles, demo disabled"}
		return append(modules, Module{"delivery", "Delivery verification", "1", "ready", "Project chains require local receipts"})
	}
	for _, m := range c.Modules {
		if m.ID == "contractor" && m.Enabled {
			modules[3] = Module{"contractor", "Git Contractor", "1", "ready", "Pinned Git copy, supervised argv and independent patch verification"}
			for _, plan := range c.Modules {
				if plan.ID == "delivery" && plan.Enabled {
					modules = append(modules, Module{"delivery", "Delivery verification", "1", "ready", "Local receipts required before task completion"})
				}
			}
			return modules
		}
	}
	if !c.DemoEnabled() {
		modules[3].Health = "unavailable"
		modules[3].Detail = "Disabled by profile"
	}
	for _, m := range c.Modules {
		if !m.Enabled {
			if m.ID == "demo" {
				modules[3].Health = "unavailable"
				modules[3].Detail = "Disabled by profile"
			} else {
				modules = append(modules, Module{m.ID, m.ID, "unknown", "unavailable", "Disabled by profile"})
			}
		}
	}
	return modules
}

func Path(arg string) (string, error) {
	if arg == "" {
		arg = os.Getenv("FS_CONFIG")
	}
	if arg == "" {
		base := os.Getenv("XDG_CONFIG_HOME")
		if base == "" {
			home, e := os.UserHomeDir()
			if e != nil {
				return "", e
			}
			base = filepath.Join(home, ".config")
		}
		arg = filepath.Join(base, "forge-spirits", "worker.yaml")
	}
	return filepath.Abs(arg)
}
func Init(path string) error {
	if e := os.MkdirAll(filepath.Dir(path), 0700); e != nil {
		return e
	}
	f, e := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if errors.Is(e, os.ErrExist) {
		return nil
	}
	if e != nil {
		return e
	}
	if _, e = f.Write(defaults); e != nil {
		f.Close()
		return e
	}
	return f.Close()
}
func strict(n *yaml.Node, path string) error {
	if n.Style&yaml.TaggedStyle != 0 || n.Kind == yaml.AliasNode || n.Anchor != "" {
		return fmt.Errorf("%s: YAML tags and aliases forbidden", path)
	}
	switch n.Kind {
	case yaml.MappingNode:
		seen := map[string]bool{}
		for i := 0; i < len(n.Content); i += 2 {
			k := n.Content[i]
			if k.Tag != "!!str" || k.Style&yaml.TaggedStyle != 0 || seen[k.Value] {
				return fmt.Errorf("%s: non-string or duplicate key at line %d", path, k.Line)
			}
			seen[k.Value] = true
			if e := strict(n.Content[i+1], path+"."+k.Value); e != nil {
				return e
			}
		}
	case yaml.SequenceNode:
		for i, child := range n.Content {
			if e := strict(child, fmt.Sprintf("%s[%d]", path, i)); e != nil {
				return e
			}
		}
	case yaml.ScalarNode:
		switch n.Tag {
		case "!!bool", "!!str", "!!null", "!!int", "!!float":
		default:
			return fmt.Errorf("%s: unsupported YAML scalar", path)
		}
		if strings.ContainsAny(n.Value, "\x00\x60") || strings.Contains(n.Value, "$(") || strings.Contains(n.Value, "${") {
			return fmt.Errorf("%s: invalid literal", path)
		}
	default:
		return errors.New("invalid YAML node")
	}
	return nil
}
func document(path string) (any, error) {
	data, e := os.ReadFile(path)
	if e != nil {
		return nil, e
	}
	d := yaml.NewDecoder(bytes.NewReader(data))
	var node yaml.Node
	if d.Decode(&node) != nil || len(node.Content) != 1 || d.Decode(new(yaml.Node)) != io.EOF {
		return nil, errors.New("expected one valid YAML document")
	}
	if e = strict(node.Content[0], "$"); e != nil {
		return nil, e
	}
	var v any
	if node.Decode(&v) != nil {
		return nil, errors.New("invalid YAML value")
	}
	if _, e = json.Marshal(v); e != nil {
		return nil, errors.New("non-JSON value")
	}
	return v, nil
}
func schemaError(e *schema.ValidationError) error {
	path := "$." + strings.Join(e.InstanceLocation, ".")
	if strings.HasSuffix(path, ".driver") {
		return fmt.Errorf("%s: unsupported driver", path)
	}
	if k, ok := e.ErrorKind.(*kind.AdditionalProperties); ok {
		return fmt.Errorf("%s.%s: unknown field", path, k.Properties[0])
	}
	if len(e.Causes) > 0 {
		var msgs []string
		for _, c := range e.Causes {
			msgs = append(msgs, schemaError(c).Error())
		}
		return errors.New(strings.Join(msgs, ", "))
	}
	return fmt.Errorf("%s: invalid %s", path, strings.Join(e.ErrorKind.KeywordPath(), "."))
}
func Load(path string) (Config, error) {
	var c Config
	v, e := document(path)
	if e != nil {
		return c, e
	}
	var doc any
	if e = json.Unmarshal(spec, &doc); e != nil {
		return c, e
	}
	compiler := schema.NewCompiler()
	if e = compiler.AddResource("config.json", doc); e != nil {
		return c, e
	}
	validator, e := compiler.Compile("config.json")
	if e != nil {
		return c, e
	}
	if e = validator.Validate(v); e != nil {
		return c, schemaError(e.(*schema.ValidationError))
	}
	data, _ := json.Marshal(v)
	if e = json.Unmarshal(data, &c); e != nil {
		return c, errors.New("invalid config")
	}
	return c, c.resolve(filepath.Dir(path))
}
func (c *Config) resolve(base string) error {
	if l := c.Worker.AttemptLimits; l != nil && l.FileMiB > l.WorkspaceMiB {
		return errors.New("file limit exceeds workspace budget")
	}
	paths := []*string{&c.Worker.DataDir}
	endpoints := []string{c.Artifacts.Endpoint}
	if b := c.Backend; b != nil {
		paths = append(paths, &b.CAFile, &b.CertFile)
		endpoints = append(endpoints, "https://"+b.GRPC, b.Events)
	}
	for _, s := range endpoints {
		if s != "" {
			u, e := url.Parse(s)
			if e != nil || u.Hostname() == "" {
				return errors.New("invalid endpoint")
			}
			if port := u.Port(); port != "" {
				n, e := strconv.Atoi(port)
				if e != nil || n < 1 || n > 65535 {
					return errors.New("port outside 1..65535")
				}
			}
		}
	}
	seen := map[string]bool{"tasks": true, "history": true, "artifacts": true}
	for i, m := range c.Modules {
		if seen[m.ID] {
			return fmt.Errorf("modules[%d]: duplicate id", i)
		}
		seen[m.ID] = true
		paths = append(paths, &c.Modules[i].ConfigFile)
	}
	if c.Tasks.Driver == "sqlite" {
		paths = append(paths, &c.Tasks.Path)
	}
	if c.Artifacts.Driver == "local" {
		paths = append(paths, &c.Artifacts.Directory)
	}
	paths = append(paths, &c.History.Path)
	used := map[string]bool{}
	for _, p := range paths {
		if strings.TrimSpace(*p) == "" || filepath.Base(*p) == ".." || (p != &c.Worker.DataDir && filepath.Base(*p) == ".") {
			return errors.New("invalid path")
		}
		dir := base
		if p == &c.Tasks.Path || p == &c.History.Path || p == &c.Artifacts.Directory {
			dir = c.Worker.DataDir
		}
		if !filepath.IsAbs(*p) {
			*p = filepath.Join(dir, *p)
		} else {
			*p = filepath.Clean(*p)
		}
		if *p == "/" || used[*p] || *p == filepath.Join(c.Worker.DataDir, "control.sock") || *p == filepath.Join(c.Worker.DataDir, "worker.lock") || *p == filepath.Join(c.Worker.DataDir, "state.db") {
			return errors.New("invalid or conflicting path")
		}
		used[*p] = true
	}
	return nil
}

// DataSecret is restricted to the two driver references on the trusted profile.
func (c Config) DataSecret(driver string) (string, error) {
	var ref string
	switch driver {
	case "postgres":
		ref = c.Tasks.DSNRef
	case "supabase-storage":
		if os.Getenv("FS_STORAGE_ENDPOINT") != c.Artifacts.Endpoint || os.Getenv("FS_STORAGE_BUCKET") != c.Artifacts.Bucket {
			return "", errors.New("storage endpoint or bucket is not bound")
		}
		ref = c.Artifacts.AccessRef
	default:
		return "", errors.New("unsupported data driver")
	}
	if ref == "" {
		return "", errors.New("missing driver credential")
	}
	b, e := secret(ref)
	return strings.TrimSpace(string(b)), e
}

func secret(ref string) ([]byte, error) {
	var b []byte
	var e error
	if strings.HasPrefix(ref, "env:") {
		b = []byte(os.Getenv(ref[4:]))
	} else {
		b, e = os.ReadFile(strings.TrimPrefix(ref, "file:"))
	}
	if e != nil || len(bytes.TrimSpace(b)) == 0 {
		return nil, errors.New("unavailable secret reference")
	}
	return b, nil
}
func (b Backend) TLS() (*tls.Config, error) {
	roots := x509.NewCertPool()
	ca, e := os.ReadFile(b.CAFile)
	if e != nil || !roots.AppendCertsFromPEM(ca) {
		return nil, errors.New("invalid backend.caFile")
	}
	cert, e := os.ReadFile(b.CertFile)
	if e != nil {
		return nil, errors.New("invalid backend.certFile")
	}
	key, e := secret(b.KeyRef)
	if e != nil {
		return nil, e
	}
	pair, e := tls.X509KeyPair(cert, key)
	if e != nil {
		return nil, errors.New("invalid backend client key pair")
	}
	if pair.Leaf == nil || time.Now().Before(pair.Leaf.NotBefore) || time.Now().After(pair.Leaf.NotAfter) {
		return nil, errors.New("invalid backend certificate lifetime")
	}
	return &tls.Config{RootCAs: roots, Certificates: []tls.Certificate{pair}, MinVersion: tls.VersionTLS13}, nil
}

// Doctor resolves references only for the daemon or an explicit offline diagnostic.
func (c Config) Doctor(injected bool) (Execution, *tls.Config, error) {
	profile := Execution{Demo: Demo{Version: 1, DurationMS: 1800}}
	demo := &profile.Demo
	var problems []error
	if limits := c.Worker.AttemptLimits; limits != nil {
		if err := limits.Validate(); err != nil {
			problems = append(problems, err)
		}
	}
	if dir := os.Getenv("FS_PROJECTS_DIR"); dir != "" {
		if !trustedRoot(dir) {
			problems = append(problems, errors.New("FS_PROJECTS_DIR requires a private absolute directory owned by the worker (0700), without symlinks"))
		}
		profile.ProjectsDir = dir
	}
	for role, driver := range map[string]string{"tasks": c.Tasks.Driver, "history": c.History.Driver, "artifacts": c.Artifacts.Driver} {
		if (role == "tasks" && (injected || driver == "postgres")) || (role == "artifacts" && driver == "supabase-storage") {
			continue
		}
		if (role == "artifacts" && driver != "local") || (role != "artifacts" && driver != "sqlite") {
			problems = append(problems, fmt.Errorf("%s: unavailable driver %s", role, driver))
		}
	}
	files := map[string]bool{c.Worker.DataDir: true, c.History.Path: false}
	if c.Artifacts.Driver == "local" {
		files[c.Artifacts.Directory] = true
	}
	if c.Tasks.Driver == "sqlite" && !injected {
		files[c.Tasks.Path] = false
	}
	for name, dir := range files {
		info, e := os.Lstat(name)
		if os.IsNotExist(e) {
			continue
		}
		if e != nil || dir && !info.IsDir() || !dir && !info.Mode().IsRegular() {
			problems = append(problems, fmt.Errorf("unexpected file type or inaccessible path %s", name))
		}
	}
	if c.Artifacts.Driver == "supabase-storage" {
		if _, e := c.DataSecret("supabase-storage"); e != nil {
			problems = append(problems, e)
		}
	}
	refs := []string{c.Artifacts.AccessRef}
	if !injected {
		refs = append(refs, c.Tasks.DSNRef)
	}
	for _, ref := range refs {
		if ref != "" {
			if _, e := secret(ref); e != nil {
				problems = append(problems, e)
			}
		}
	}
	for _, m := range c.Modules {
		if !m.Enabled {
			continue
		}
		if m.ID == "contractor" {
			v, e := document(m.ConfigFile)
			if e != nil {
				problems = append(problems, e)
				continue
			}
			data, _ := json.Marshal(v)
			d := json.NewDecoder(bytes.NewReader(data))
			d.DisallowUnknownFields()
			p := new(runner.Profile)
			if d.Decode(p) != nil {
				problems = append(problems, errors.New("invalid contractor settings"))
				continue
			}
			if e = p.Validate(filepath.Dir(m.ConfigFile)); e != nil {
				problems = append(problems, e)
				continue
			}
			for _, path := range []string{c.Worker.DataDir, c.Tasks.Path, c.History.Path, c.Artifacts.Directory} {
				if path != "" && inside(p.Repository, path) {
					problems = append(problems, errors.New("contractor requires storage outside the source checkout"))
				}
			}
			profile.Contractor = p
			continue
		}
		if m.ID == "delivery" {
			// Validate after the Contractor regardless of module order.
			continue
		}
		if m.ID != "demo" {
			problems = append(problems, fmt.Errorf("unregistered module %s", m.ID))
			continue
		}
		v, e := document(m.ConfigFile)
		if e != nil {
			problems = append(problems, e)
			continue
		}
		data, _ := json.Marshal(v)
		d := json.NewDecoder(bytes.NewReader(data))
		d.DisallowUnknownFields()
		demo.Version = 0
		if d.Decode(demo) != nil || demo.Version != 1 || demo.DurationMS < 10 || demo.DurationMS > 30000 {
			problems = append(problems, errors.New("demo requires version 1 and durationMs 10..30000"))
		}
	}
	for _, m := range c.Modules {
		if m.ID != "delivery" || !m.Enabled {
			continue
		}
		var plan delivery.Profile
		if err := strictjson.Read(m.ConfigFile, &plan); err != nil {
			problems = append(problems, errors.New("invalid delivery profile"))
			continue
		}
		contractor := profile.Contractor
		if contractor == nil || plan.ProjectID != contractor.ProjectID ||
			plan.Patch != nil && plan.Patch.BaseCommit != contractor.Commit ||
			plan.Chain != nil && plan.Chain.BaseCommit != contractor.Commit {
			problems = append(problems, errors.New("delivery requires a matching Git Contractor project and revision"))
			continue
		}
		journal := filepath.Join(c.Worker.DataDir, "delivery")
		if inside(contractor.Repository, m.ConfigFile) || inside(contractor.Repository, journal) {
			problems = append(problems, errors.New("delivery profile and journal must be outside the source checkout"))
			continue
		}
		gate, err := delivery.NewGate(journal, plan)
		if err != nil {
			problems = append(problems, fmt.Errorf("invalid local delivery plan: %w", err))
			continue
		}
		profile.Delivery = gate
	}
	var tc *tls.Config
	if c.Backend != nil {
		var e error
		tc, e = c.Backend.TLS()
		if e != nil {
			problems = append(problems, e)
		}
	}
	if profile.Contractor != nil || profile.ProjectsDir != "" {
		for _, m := range c.Modules {
			if m.ID == "demo" && m.Enabled {
				problems = append(problems, errors.New("demo cannot be combined with contractor or FS_PROJECTS_DIR"))
			}
		}
	}
	return profile, tc, errors.Join(problems...)
}

// Resolve the existing prefix, including symlinks above a future data directory.
func inside(root, path string) bool {
	for {
		actual, e := filepath.EvalSymlinks(path)
		if e == nil {
			rel, e := filepath.Rel(root, actual)
			return e != nil || rel == "." || filepath.IsLocal(rel)
		}
		if !os.IsNotExist(e) || filepath.Dir(path) == path {
			return true
		}
		path = filepath.Dir(path)
	}
}
