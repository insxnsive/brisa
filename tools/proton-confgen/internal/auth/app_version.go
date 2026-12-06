package auth

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"protonvpn-wg-confgen/internal/constants"
)

const (
	clientVersionCacheFileName = "proton-client-version.json"
	maxClientVersionCacheBytes = 4096
	maxVersionResponseBytes    = 65536
	clientVersionFetchTimeout  = 5 * time.Second
)

type cachedClientVersion struct {
	ClientVersion string `json:"clientVersion"`
	UpdatedAt     string `json:"updatedAt"`
}

var versionsURLOverride struct {
	sync.RWMutex
	url string
}

// SetVersionsURLForTesting replaces the versions endpoint for the duration of a
// test and returns a callback that restores the previous value. An empty string
// restores the production behavior.
func SetVersionsURLForTesting(versionURL string) (restore func()) {
	versionsURLOverride.Lock()
	previous := versionsURLOverride.url
	versionsURLOverride.url = versionURL
	versionsURLOverride.Unlock()

	return func() {
		versionsURLOverride.Lock()
		versionsURLOverride.url = previous
		versionsURLOverride.Unlock()
	}
}

func currentVersionsURLOverride() string {
	versionsURLOverride.RLock()
	defer versionsURLOverride.RUnlock()
	return versionsURLOverride.url
}

// effectiveVersionsURL decides whether this process may talk to the public
// versions file. A test override wins. The default API keeps the production
// URL. Any other API URL, such as an httptest server, is treated as offline and
// returns an empty string so unit tests never reach GitHub or mutate the
// process-wide client version.
func effectiveVersionsURL(apiURL string) string {
	if override := currentVersionsURLOverride(); override != "" {
		return override
	}
	if apiURL == "" || apiURL == constants.DefaultAPIURL {
		return constants.DefaultVersionsURL
	}
	return ""
}

func clientVersionCachePath(sessionFilePath string) string {
	return filepath.Join(filepath.Dir(sessionFilePath), clientVersionCacheFileName)
}

func validateCacheDirectory(directory string) error {
	info, err := os.Lstat(directory)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return fmt.Errorf("client version cache directory is not a regular directory")
	}
	return nil
}

func validateCacheTarget(path string) error {
	info, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return fmt.Errorf("client version cache is not a regular file")
	}
	if info.Size() > maxClientVersionCacheBytes {
		return fmt.Errorf("client version cache exceeds the permitted size")
	}
	return nil
}

func readClientVersionCache(path string) (cachedClientVersion, bool) {
	var cached cachedClientVersion
	if err := validateCacheDirectory(filepath.Dir(path)); err != nil {
		return cached, false
	}
	// Lstat rejects symlinks and non-regular files before they are opened.
	lstatInfo, err := os.Lstat(path)
	if err != nil || lstatInfo.Mode()&os.ModeSymlink != 0 || !lstatInfo.Mode().IsRegular() || lstatInfo.Size() > maxClientVersionCacheBytes {
		return cached, false
	}
	file, err := os.Open(path)
	if err != nil {
		return cached, false
	}
	defer func() { _ = file.Close() }()

	// Re-check the opened handle: os.SameFile defeats a swap between the Lstat
	// and the Open. The size check runs again because the file may have grown.
	fstatInfo, err := file.Stat()
	if err != nil || !os.SameFile(lstatInfo, fstatInfo) || !fstatInfo.Mode().IsRegular() || fstatInfo.Size() > maxClientVersionCacheBytes {
		return cached, false
	}

	body, err := io.ReadAll(io.LimitReader(file, maxClientVersionCacheBytes+1))
	if err != nil || len(body) > maxClientVersionCacheBytes {
		return cached, false
	}
	if err := json.Unmarshal(body, &cached); err != nil {
		return cached, false
	}
	return cached, true
}

// writeClientVersionCache stores the adopted version atomically next to the
// session file. Failures are best effort: a read-only config directory must not
// break a login that already succeeded.
func writeClientVersionCache(sessionFilePath, version string) error {
	path := clientVersionCachePath(sessionFilePath)
	directory := filepath.Dir(path)
	if err := os.MkdirAll(directory, 0o700); err != nil {
		return err
	}
	if err := validateCacheDirectory(directory); err != nil {
		return err
	}
	if err := validateCacheTarget(path); err != nil {
		return err
	}

	payload, err := json.Marshal(cachedClientVersion{
		ClientVersion: version,
		UpdatedAt:     time.Now().UTC().Format(time.RFC3339),
	})
	if err != nil {
		return err
	}

	tmp, err := os.CreateTemp(directory, ".proton-client-version-*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	defer func() { _ = os.Remove(tmpPath) }()

	if err = tmp.Chmod(0o600); err == nil {
		_, err = tmp.Write(payload)
	}
	if closeErr := tmp.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	return replaceSessionFile(tmpPath, path)
}

// LoadCachedClientVersion adopts a previously fetched version when the cache is
// intact and newer than the compiled-in value. It never downgrades.
func LoadCachedClientVersion(sessionFilePath string) {
	if sessionFilePath == "" {
		return
	}
	cached, ok := readClientVersionCache(clientVersionCachePath(sessionFilePath))
	if !ok {
		return
	}
	constants.SetClientVersionIfNewer(cached.ClientVersion)
}

// CommitClientVersionCache persists the runtime version once Proton has
// answered a request with it. A fetched or cached version is never written
// before that acceptance, so a bogus versions.yml line cannot poison the next
// start.
func CommitClientVersionCache(sessionFilePath string) {
	if sessionFilePath == "" {
		return
	}
	current := constants.GetClientVersion()
	if current == constants.GetCompiledClientVersion() {
		return
	}
	_ = writeClientVersionCache(sessionFilePath, current)
}

// DeleteClientVersionCache removes a poisonable cache entry without following
// symlinks or touching anything outside the validated session directory.
func DeleteClientVersionCache(sessionFilePath string) {
	if sessionFilePath == "" {
		return
	}
	path := clientVersionCachePath(sessionFilePath)
	if err := validateCacheDirectory(filepath.Dir(path)); err != nil {
		return
	}
	info, err := os.Lstat(path)
	if err != nil {
		return
	}
	if info.Mode()&os.ModeSymlink == 0 && !info.Mode().IsRegular() {
		return
	}
	_ = os.Remove(path)
}

// RefreshClientVersionContext fetches the published versions file and adopts
// the highest valid version when it is newer. Caching is separate so only a
// version Proton has accepted is persisted; see CommitClientVersionCache. It
// returns the adopted version and true only when the process-wide header
// changed.
func RefreshClientVersionContext(ctx context.Context, httpClient *http.Client, apiURL, sessionFilePath string) (string, bool) {
	target := effectiveVersionsURL(apiURL)
	if target == "" {
		return "", false
	}
	parsed, err := url.Parse(target)
	if err != nil {
		return "", false
	}
	if parsed.Scheme != "https" && !(currentVersionsURLOverride() != "" && isLoopbackHost(parsed.Hostname())) {
		return "", false
	}
	if httpClient == nil {
		httpClient = &http.Client{}
	}

	requestCtx, cancel := context.WithTimeout(ctx, clientVersionFetchTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(requestCtx, http.MethodGet, target, nil)
	if err != nil {
		return "", false
	}

	resp, err := httpClient.Do(req)
	if err != nil {
		return "", false
	}
	defer func() { _ = resp.Body.Close() }()

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxVersionResponseBytes+1))
	if err != nil || len(body) > maxVersionResponseBytes {
		return "", false
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", false
	}

	best := highestVersion(string(body))
	if best == "" {
		return "", false
	}
	if !constants.SetClientVersionIfNewer(best) {
		return "", false
	}
	return best, true
}

func isLoopbackHost(host string) bool {
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// highestVersion extracts the highest strict X.Y.Z value from the
// "version: X.Y.Z" lines that the upstream versions file publishes.
func highestVersion(body string) string {
	compiledMajor, _, _, compiledOK := constants.ParseSemver(constants.GetCompiledClientVersion())
	best := ""
	for _, line := range strings.Split(body, "\n") {
		trimmed := strings.TrimSpace(line)
		if !strings.HasPrefix(trimmed, "version:") {
			continue
		}
		candidate := strings.Trim(strings.TrimSpace(strings.TrimPrefix(trimmed, "version:")), `"'`)
		candidateMajor, _, _, ok := constants.ParseSemver(candidate)
		if !ok {
			continue
		}
		// Ignore an implausible major jump here as well. Otherwise one bogus
		// line would shadow a valid same-generation update sitting next to it.
		if compiledOK && candidateMajor > compiledMajor+1 {
			continue
		}
		if best == "" {
			best = candidate
			continue
		}
		if cmp, ok := constants.CompareSemver(candidate, best); ok && cmp > 0 {
			best = candidate
		}
	}
	return best
}
