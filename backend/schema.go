package backend

import (
	_ "embed"
	"encoding/json"
	"regexp"
	"strconv"

	"github.com/santhosh-tekuri/jsonschema/v6"
)

//go:generate sh generate.sh
//go:embed schemas.json
var bundle []byte

type object = map[string]any

var idPattern = regexp.MustCompile("^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
var matchPattern = regexp.MustCompile(`^"[1-9][0-9]{0,19}"$`)
var schemas = compileSchemas()

func compileSchemas() map[string]*jsonschema.Schema {
	var root object
	if err := json.Unmarshal(bundle, &root); err != nil {
		panic(err)
	}
	c := jsonschema.NewCompiler()
	c.AssertFormat()
	result := map[string]*jsonschema.Schema{}
	for role, sides := range map[string][]string{"panel": {"client", "server"}, "worker": {"worker", "backend"}} {
		path := "urn:forge:" + role
		if err := c.AddResource(path, root[role]); err != nil {
			panic(err)
		}
		for _, side := range sides {
			result[side] = c.MustCompile(path + "#/$defs/" + side)
		}
	}
	if err := c.AddResource("urn:forge:api", root); err != nil {
		panic(err)
	}
	for name := range root["components"].(object)["schemas"].(object) {
		result[name] = c.MustCompile("urn:forge:api#/components/schemas/" + name)
	}
	return result
}

func decode(data []byte, name string) (object, error) {
	var v object
	if json.Unmarshal(data, &v) != nil || schemas[name].Validate(v) != nil {
		return nil, invalid
	}
	return v, nil
}
func encode(v any) []byte {
	data, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return data
}
func decimal(n uint64) string           { return strconv.FormatUint(n, 10) }
func field(o object, key string) string { s, _ := o[key].(string); return s }
func number(s string) uint64            { n, _ := strconv.ParseUint(s, 10, 64); return n }

var sensitive = regexp.MustCompile(`(?i)(bearer\s+|basic\s+|(?:secret|password|passwd|authorization|cookie|token|api[_-]?key|credential|signature)["']?\s*[:=]|-----BEGIN .*PRIVATE KEY|://[^/\s]+@|sk-[a-z0-9_-]{12,}|gh[pousr]_[a-z0-9]+|https?://\S+\?)`)

// Never persist tool payloads. Treat suspect free text as a single unit
// so a partially masked credential cannot survive in a multi-line message.
func redact(v any) {
	switch o := v.(type) {
	case object:
		for k, x := range o {
			switch k {
			case "text", "agent", "model", "name", "version", "detail", "summary", "evidence":
				if (k == "text" && o["kind"] == "tool") || sensitive.MatchString(field(o, k)) {
					o[k] = "[redacted]"
				}
			default:
				redact(x)
			}
		}
	case []any:
		for _, x := range o {
			redact(x)
		}
	}
}
