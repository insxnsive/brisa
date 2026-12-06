package constants

import (
	"regexp"
	"strings"
	"testing"
)

func TestAppVersionMatchesOfficialLinuxClient(t *testing.T) {
	if !strings.HasPrefix(AppVersion, "linux-vpn-gui@"+ClientVersion+"+") {
		t.Fatalf("AppVersion = %q; want linux-vpn-gui@%s+<arch>", AppVersion, ClientVersion)
	}
	if strings.HasPrefix(AppVersion, "linux-vpn@") {
		t.Fatalf("AppVersion = %q; retired linux-vpn form rejected", AppVersion)
	}
	if !regexp.MustCompile(`^linux-vpn-gui@\d+\.\d+\.\d+\+[a-z0-9-]+$`).MatchString(AppVersion) {
		t.Fatalf("AppVersion = %q; want linux-vpn-gui@X.Y.Z+<arch>", AppVersion)
	}
	if UserAgent != "ProtonVPN/"+ClientVersion+" (Linux; ubuntu/26.04)" {
		t.Fatalf("UserAgent = %q", UserAgent)
	}
}

func TestDefaultClientVersionIsCurrent(t *testing.T) {
	if got := GetClientVersion(); got != "6.2.0" {
		t.Fatalf("GetClientVersion() = %q; want 6.2.0", got)
	}
	if got := GetAppVersion(); got != AppVersion {
		t.Fatalf("GetAppVersion() = %q; want %q", got, AppVersion)
	}
	if got := GetUserAgent(); got != UserAgent {
		t.Fatalf("GetUserAgent() = %q; want %q", got, UserAgent)
	}
}

func TestCompareSemver(t *testing.T) {
	tests := []struct {
		a, b string
		want int
		ok   bool
	}{
		{"6.2.0", "6.2.0", 0, true},
		{"6.2.1", "6.2.0", 1, true},
		{"6.2.0", "6.2.1", -1, true},
		{"6.10.0", "6.9.9", 1, true},
		{"7.0.0", "6.99.99", 1, true},
		{"6.2", "6.2.0", 0, false},
		{"6.2.0.1", "6.2.0", 0, false},
		{"v6.2.0", "6.2.0", 0, false},
		{"6.2.0-beta", "6.2.0", 0, false},
	}
	for _, tt := range tests {
		got, ok := CompareSemver(tt.a, tt.b)
		if got != tt.want || ok != tt.ok {
			t.Fatalf("CompareSemver(%q, %q) = %d, %v; want %d, %v", tt.a, tt.b, got, ok, tt.want, tt.ok)
		}
	}
}

func TestSetClientVersionIfNewerRejectsDowngradesAndInvalidValues(t *testing.T) {
	restore := SetClientVersionForTesting("6.2.0")
	defer restore()

	for _, candidate := range []string{"6.2.0", "6.1.9", "", "6.2", "6.2.0.1", "v6.2.1", "6.2.1-beta", "6.2.x", " 6.2.1", "6.2.1 "} {
		if SetClientVersionIfNewer(candidate) {
			t.Fatalf("SetClientVersionIfNewer(%q) = true; want false", candidate)
		}
	}
	if got := GetClientVersion(); got != "6.2.0" {
		t.Fatalf("GetClientVersion() = %q; rejected candidate changed the version", got)
	}

	if !SetClientVersionIfNewer("6.3.0") {
		t.Fatal("SetClientVersionIfNewer(6.3.0) = false; want true")
	}
	if got := GetClientVersion(); got != "6.3.0" {
		t.Fatalf("GetClientVersion() = %q; want 6.3.0", got)
	}
	if !strings.HasPrefix(GetAppVersion(), "linux-vpn-gui@6.3.0+") {
		t.Fatalf("GetAppVersion() = %q; want refreshed app version", GetAppVersion())
	}
	if GetUserAgent() != "ProtonVPN/6.3.0 (Linux; ubuntu/26.04)" {
		t.Fatalf("GetUserAgent() = %q; want refreshed user agent", GetUserAgent())
	}
}

func TestSetClientVersionForTestingRestores(t *testing.T) {
	before := GetClientVersion()
	beforeCompiled := GetCompiledClientVersion()
	restore := SetClientVersionForTesting("7.0.0")
	if got := GetClientVersion(); got != "7.0.0" {
		t.Fatalf("GetClientVersion() = %q; want 7.0.0", got)
	}
	if got := GetCompiledClientVersion(); got != beforeCompiled {
		t.Fatalf("GetCompiledClientVersion() = %q during test; want unchanged %q", got, beforeCompiled)
	}
	restore()
	if got := GetClientVersion(); got != before {
		t.Fatalf("GetClientVersion() after restore = %q; want %q", got, before)
	}
	if got := GetCompiledClientVersion(); got != beforeCompiled {
		t.Fatalf("GetCompiledClientVersion() after restore = %q; want %q", got, beforeCompiled)
	}
}

func TestCompiledBaselineAndRollback(t *testing.T) {
	compiled := GetCompiledClientVersion()
	restore := SetClientVersionForTesting(compiled)
	defer restore()

	if !SetClientVersionIfNewer("6.3.0") {
		t.Fatal("SetClientVersionIfNewer(6.3.0) = false; want true")
	}
	if !ResetToCompiledClientVersion() {
		t.Fatal("ResetToCompiledClientVersion() = false; want true")
	}
	if got := GetClientVersion(); got != compiled {
		t.Fatalf("GetClientVersion() after reset = %q; want compiled %q", got, compiled)
	}
	if ResetToCompiledClientVersion() {
		t.Fatal("ResetToCompiledClientVersion() at baseline = true; want false")
	}
}

func TestSetClientVersionIfNewerRejectsAnomalousMajorJump(t *testing.T) {
	restore := SetClientVersionForTesting("6.2.0")
	defer restore()

	for _, candidate := range []string{"8.0.0", "9.9.9"} {
		if SetClientVersionIfNewer(candidate) {
			t.Fatalf("SetClientVersionIfNewer(%q) = true; anomalous major jump must be rejected", candidate)
		}
	}
	if !SetClientVersionIfNewer("7.0.0") {
		t.Fatal("SetClientVersionIfNewer(7.0.0) = false; one major step is allowed")
	}
}

func TestOfficialArch(t *testing.T) {
	tests := map[string]string{
		"amd64":   "x86-64",
		"arm64":   "aarch64",
		"arm":     "armv7l",
		"riscv64": "riscv64",
	}
	for goarch, want := range tests {
		if got := officialArch(goarch); got != want {
			t.Fatalf("officialArch(%q) = %q; want %q", goarch, got, want)
		}
	}
}
