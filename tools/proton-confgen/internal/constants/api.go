// Package constants defines constants used throughout the application.
package constants

import (
	"runtime"
	"strconv"
	"strings"
	"sync"
)

// API endpoints
// Paths match the ProtonVPN Linux reference client (python-proton-core/python-proton-vpn-api-core).
const (
	DefaultAPIURL   = "https://vpn-api.proton.me"
	AuthInfoPath    = "/auth/info"
	AuthPath        = "/auth"
	TwoFAPath       = "/auth/2fa"
	RefreshPath     = "/auth/refresh"
	VPNSettingsPath = "/vpn/v2"
	CertificatePath = "/vpn/v1/certificate"
	LogicalsPath    = "/vpn/v1/logicals"
	// CaptchaPath serves the human verification widget for this API entry point.
	CaptchaPath = "/core/v4/captcha"
)

// DefaultVersionsURL publishes the client version that Proton currently accepts.
// It mirrors the source used by the pinned Makefile fallback.
const DefaultVersionsURL = "https://raw.githubusercontent.com/ProtonVPN/python-proton-vpn-api-core/stable/versions.yml"

// ClientVersion is the official ProtonVPN Linux client version sent in the app
// version header. Source: https://raw.githubusercontent.com/ProtonVPN/python-proton-vpn-api-core/stable/versions.yml
// Proton began rejecting linux-vpn@4.17.2 with HTTP 422 code 5003 on 2026-11-19.
//
// It is a variable so the build can pin it with
// -ldflags "-X .../internal/constants.ClientVersion=X.Y.Z" and so a newer value
// discovered at runtime can replace it. Read and write it through the helpers
// below; direct reads race with runtime self-healing.
var ClientVersion = "6.2.0"

// API version headers are filled in init when not overridden at build time via
// ldflags: -X .../internal/constants.ClientVersion=X.Y.Z
var (
	AppVersion = ""
	UserAgent  = ""
)

// versionMu guards ClientVersion, AppVersion and UserAgent once the process is
// running. init runs before any goroutine can observe them.
var versionMu sync.RWMutex

// compiledClientVersion is the value pinned at build time. Runtime
// self-healing can move ClientVersion upward, but this baseline never changes,
// so a bad cache or mirror entry can always be rolled back to a known version.
var compiledClientVersion string

func init() {
	compiledClientVersion = ClientVersion
	if AppVersion == "" {
		AppVersion = buildAppVersion(ClientVersion)
	}
	if UserAgent == "" {
		UserAgent = buildUserAgent(ClientVersion)
	}
}

func buildAppVersion(version string) string {
	return "linux-vpn-gui@" + version + "+" + officialArch(runtime.GOARCH)
}

func buildUserAgent(version string) string {
	return "ProtonVPN/" + version + " (Linux; ubuntu/26.04)"
}

// GetClientVersion returns the client version currently sent to Proton.
func GetClientVersion() string {
	versionMu.RLock()
	defer versionMu.RUnlock()
	return ClientVersion
}

// GetAppVersion returns the x-pm-appversion value for the current version.
func GetAppVersion() string {
	versionMu.RLock()
	defer versionMu.RUnlock()
	return AppVersion
}

// GetUserAgent returns the User-Agent value for the current version.
func GetUserAgent() string {
	versionMu.RLock()
	defer versionMu.RUnlock()
	return UserAgent
}

// GetCompiledClientVersion returns the version pinned at build time.
func GetCompiledClientVersion() string {
	versionMu.RLock()
	defer versionMu.RUnlock()
	return compiledClientVersion
}

// ResetToCompiledClientVersion restores the build-time version and its derived
// headers. It returns false when the process already runs the compiled value.
func ResetToCompiledClientVersion() bool {
	versionMu.Lock()
	defer versionMu.Unlock()
	if ClientVersion == compiledClientVersion {
		return false
	}
	applyVersionLocked(compiledClientVersion)
	return true
}

func officialArch(goarch string) string {
	switch goarch {
	case "amd64":
		return "x86-64"
	case "arm64":
		return "aarch64"
	case "arm":
		return "armv7l"
	default:
		return goarch
	}
}

// ParseSemver parses a strict ASCII X.Y.Z version. Pre-release suffixes,
// prefixes and partial versions are rejected so a malformed upstream line can
// never become the header Proton sees.
func ParseSemver(v string) (major, minor, patch int, ok bool) {
	parts := strings.Split(v, ".")
	if len(parts) != 3 {
		return 0, 0, 0, false
	}
	values := [3]int{}
	for i, part := range parts {
		if part == "" {
			return 0, 0, 0, false
		}
		for _, r := range part {
			if r < '0' || r > '9' {
				return 0, 0, 0, false
			}
		}
		n, err := strconv.Atoi(part)
		if err != nil || n < 0 {
			return 0, 0, 0, false
		}
		values[i] = n
	}
	return values[0], values[1], values[2], true
}

// CompareSemver compares two strict X.Y.Z versions. It returns -1, 0 or 1 and
// false when either value is not a valid semver.
func CompareSemver(a, b string) (int, bool) {
	aMajor, aMinor, aPatch, aOK := ParseSemver(a)
	bMajor, bMinor, bPatch, bOK := ParseSemver(b)
	if !aOK || !bOK {
		return 0, false
	}
	return compareParts(aMajor, aMinor, aPatch, bMajor, bMinor, bPatch), true
}

func compareParts(aMajor, aMinor, aPatch, bMajor, bMinor, bPatch int) int {
	switch {
	case aMajor != bMajor:
		return sign(aMajor - bMajor)
	case aMinor != bMinor:
		return sign(aMinor - bMinor)
	case aPatch != bPatch:
		return sign(aPatch - bPatch)
	default:
		return 0
	}
}

func sign(n int) int {
	switch {
	case n > 0:
		return 1
	case n < 0:
		return -1
	default:
		return 0
	}
}

// SetClientVersionIfNewer adopts candidate only when it is a valid version
// strictly newer than the current one. It refreshes the derived headers under
// the same lock. A downgrade or malformed value leaves the build pinned version
// untouched, so a compromised or stale mirror cannot weaken the header.
func SetClientVersionIfNewer(candidate string) bool {
	major, minor, patch, ok := ParseSemver(candidate)
	if !ok {
		return false
	}

	versionMu.Lock()
	defer versionMu.Unlock()
	// A jump of more than one major release from the compiled baseline is not
	// a plausible same-generation update. It usually means the mirror is wrong
	// or hostile, so it must not poison the runtime header or the cache.
	if compiledMajor, _, _, compiledOK := ParseSemver(compiledClientVersion); compiledOK && major > compiledMajor+1 {
		return false
	}
	currentMajor, currentMinor, currentPatch, currentOK := ParseSemver(ClientVersion)
	if currentOK && compareParts(major, minor, patch, currentMajor, currentMinor, currentPatch) <= 0 {
		return false
	}
	applyVersionLocked(candidate)
	return true
}

// SetClientVersionForTesting sets every derived value unconditionally and
// returns a callback that restores the previous state. The compiled baseline
// stays unchanged while the test runs, so rollback tests can target it.
func SetClientVersionForTesting(version string) (restore func()) {
	versionMu.Lock()
	previousVersion := ClientVersion
	previousAppVersion := AppVersion
	previousUserAgent := UserAgent
	previousCompiled := compiledClientVersion
	applyVersionLocked(version)
	versionMu.Unlock()

	return func() {
		versionMu.Lock()
		ClientVersion = previousVersion
		AppVersion = previousAppVersion
		UserAgent = previousUserAgent
		compiledClientVersion = previousCompiled
		versionMu.Unlock()
	}
}

// applyVersionLocked requires versionMu to be held for writing.
func applyVersionLocked(version string) {
	ClientVersion = version
	AppVersion = buildAppVersion(version)
	UserAgent = buildUserAgent(version)
}

// API response codes
// Reference: proton-python-client/proton/api.py checks for codes 1000 and 1001
const (
	APICodeSuccess     = 1000
	APICodeMultiStatus = 1001 // Also indicates success in some contexts
)

// IsSuccessCode checks if an API response code indicates success
func IsSuccessCode(code int) bool {
	return code == APICodeSuccess || code == APICodeMultiStatus
}

// Server/feature status values
const (
	StatusOnline = 1
	EnabledTrue  = 1
)
