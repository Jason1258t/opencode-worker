package worker

import (
	"os"
	"testing"

	"forge.local/worker/config"
)

// Verify the kernel format without manufacturing load or assuming an idle host.
func TestAdmissionLinuxPressure(t *testing.T) {
	sensors := os.DirFS("/proc/pressure")
	for _, name := range []string{"cpu", "memory", "io"} {
		data, err := os.ReadFile("/proc/pressure/" + name)
		if os.IsNotExist(err) {
			t.Skip("kernel PSI disabled")
		}
		if err != nil {
			t.Fatal(err)
		}
		if _, ok := pressureAvg10(string(data)); !ok {
			t.Fatalf("cannot parse kernel %s pressure", name)
		}
	}
	policy := config.Admission{MinFreeMiB: 1, PSI: &config.Pressure{CPU: 80, Memory: 10, IO: 30}}
	switch reason := admissionReason(policy, t.TempDir(), sensors); reason {
	case "", "workspace disk space below minimum", "cpu pressure too high", "memory pressure too high", "io pressure too high":
		t.Logf("kernel admission reason %q", reason)
	default:
		t.Fatal(reason)
	}
}
