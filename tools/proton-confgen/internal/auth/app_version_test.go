package auth

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"protonvpn-wg-confgen/internal/api"
	"protonvpn-wg-confgen/internal/config"
	"protonvpn-wg-confgen/internal/constants"
)

func TestAuthenticationErrorMapsAppVersionCodes(t *testing.T) {
	for _, code := range []int{CodeAppVersionMissing, CodeAppVersionBad, CodeAPIVersionInvalid} {
		if err := newAuthenticationError(code); !IsAppVersionError(err) {
			t.Fatalf("newAuthenticationError(%d) = %T; want AppVersionError", code, err)
		}
		if err := newTwoFactorError(code); !IsAppVersionError(err) {
			t.Fatalf("newTwoFactorError(%d) = %T; want AppVersionError", code, err)
		}
		if err := appVersionRejection([]byte(fmt.Sprintf(`{"Code":%d}`, code))); !IsAppVersionError(err) {
			t.Fatalf("appVersionRejection(%d) = %T; want AppVersionError", code, err)
		}
	}
	if !IsTwoFactorError(newTwoFactorError(9100)) {
		t.Fatal("ordinary 2FA code lost its TwoFactorError type")
	}
	if appVersionRejection([]byte(`{"Code":8002}`)) != nil {
		t.Fatal("non-version code became an app version error")
	}
}

func TestAppVersionErrorsCarryUpdateMessage(t *testing.T) {
	err := &AppVersionError{Code: CodeAppVersionBad}
	if !containsAll(err.Error(), "Proton", "5003", "Brisa") {
		t.Fatalf("message = %q", err.Error())
	}
	if (&AppVersionError{}).Error() != "Proton no longer accepts this app version; update Brisa" {
		t.Fatalf("zero-code message = %q", (&AppVersionError{}).Error())
	}
}

func TestAuthInfoAndTwoFAReturnAppVersionError(t *testing.T) {
	for _, code := range []int{CodeAppVersionMissing, CodeAppVersionBad, CodeAPIVersionInvalid} {
		t.Run(fmt.Sprintf("code_%d", code), func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				switch r.URL.Path {
				case "/auth/info":
					w.WriteHeader(http.StatusServiceUnavailable)
					_, _ = fmt.Fprintf(w, `{"Code":%d}`, code)
				case "/auth/2fa":
					w.WriteHeader(http.StatusServiceUnavailable)
					_, _ = fmt.Fprintf(w, `{"Code":%d}`, code)
				default:
					http.NotFound(w, r)
				}
			}))
			defer server.Close()
			client := NewClient(&config.Config{APIURL: server.URL, Username: "synthetic@example.com"})

			if _, err := client.getAuthInfoContext(context.Background()); !IsAppVersionError(err) {
				t.Fatalf("auth info error = %T %v; want AppVersionError", err, err)
			}
			if _, err := client.submit2FA(&api.Session{AccessToken: "synthetic-access", UID: "synthetic-uid"}, "123456"); !IsAppVersionError(err) {
				t.Fatalf("2FA error = %T %v; want AppVersionError", err, err)
			}
		})
	}
}

func TestAuthEndpointReturnsAppVersionError(t *testing.T) {
	for _, code := range []int{CodeAppVersionMissing, CodeAppVersionBad, CodeAPIVersionInvalid} {
		t.Run(fmt.Sprintf("code_%d", code), func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/auth" {
					http.NotFound(w, r)
					return
				}
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = fmt.Fprintf(w, `{"Code":%d}`, code)
			}))
			defer server.Close()
			client := NewClient(&config.Config{APIURL: server.URL, Username: "synthetic@example.com"})

			if _, err := client.sendAuthRequestContext(context.Background(), map[string]any{"Username": "synthetic"}); !IsAppVersionError(err) {
				t.Fatalf("auth error = %T %v; want AppVersionError", err, err)
			}
		})
	}
}

func TestRefreshSessionPreservesAppVersionRejection(t *testing.T) {
	for _, code := range []int{CodeAppVersionMissing, CodeAppVersionBad, CodeAPIVersionInvalid} {
		for _, status := range []int{http.StatusUnprocessableEntity, http.StatusUnauthorized, http.StatusForbidden, http.StatusOK, http.StatusServiceUnavailable} {
			t.Run(fmt.Sprintf("code_%d_HTTP_%d", code, status), func(t *testing.T) {
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					w.WriteHeader(status)
					_, _ = fmt.Fprintf(w, `{"Code":%d}`, code)
				}))
				defer server.Close()

				_, err := RefreshSessionContext(context.Background(), server.Client(), server.URL, auditSession("access", "refresh", 3600))
				if !IsAppVersionError(err) {
					t.Fatalf("RefreshSessionContext() error = %T %v; want AppVersionError", err, err)
				}
			})
		}
	}
}

func TestVerifySessionStatusPreservesAppVersionRejection(t *testing.T) {
	for _, code := range []int{CodeAppVersionMissing, CodeAppVersionBad, CodeAPIVersionInvalid} {
		for _, status := range []int{http.StatusUnprocessableEntity, http.StatusUnauthorized, http.StatusOK} {
			t.Run(fmt.Sprintf("code_%d_HTTP_%d", code, status), func(t *testing.T) {
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					w.WriteHeader(status)
					_, _ = fmt.Fprintf(w, `{"Code":%d}`, code)
				}))
				defer server.Close()

				valid, err := VerifySessionStatusContext(context.Background(), server.Client(), server.URL, auditSession("access", "refresh", 3600))
				if valid || !IsAppVersionError(err) {
					t.Fatalf("VerifySessionStatusContext() = %v, %T %v; want false, AppVersionError", valid, err, err)
				}
			})
		}
	}
}

func TestVerifySessionStatusStillRejectsRealUnauthorized(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = fmt.Fprint(w, `{"Code":8002}`)
	}))
	defer server.Close()

	valid, err := VerifySessionStatusContext(context.Background(), server.Client(), server.URL, auditSession("access", "refresh", 3600))
	if valid || !IsSessionInvalid(err) {
		t.Fatalf("VerifySessionStatusContext() = %v, %T %v; want SessionInvalidError", valid, err, err)
	}
}

func TestVerifySessionStatusOversizedNon2xxKeepsSession(t *testing.T) {
	root := t.TempDir()
	file := filepath.Join(root, "proton-session.json")
	if err := NewSessionStore(file).Save(auditSession("access", "refresh", 3600), "audit@example.com", time.Hour); err != nil {
		t.Fatalf("Save() error = %v", err)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnprocessableEntity)
		_, _ = w.Write([]byte(strings.Repeat("x", int(maxAuthResponseBytes)+1)))
	}))
	defer server.Close()

	client := NewClient(&config.Config{APIURL: server.URL, Username: "audit@example.com", SessionFile: file})
	_, _, err := client.CheckSession()
	var protocolErr *ProtocolError
	if !errors.As(err, &protocolErr) {
		t.Fatalf("CheckSession() error = %T %v; want ProtocolError", err, err)
	}
	if _, statErr := os.Stat(file); statErr != nil {
		t.Fatalf("saved session removed after oversized response: %v", statErr)
	}
}

func TestAuthenticateAndCheckSessionKeepFileOnAppVersionError(t *testing.T) {
	for _, operation := range []string{"authenticate", "check-session"} {
		t.Run(operation, func(t *testing.T) {
			root := t.TempDir()
			file := filepath.Join(root, "proton-session.json")
			saved := auditSession("access-old", "refresh-old", 30*24*60*60)
			if err := NewSessionStore(file).Save(saved, "audit@example.com", 30*24*time.Hour); err != nil {
				t.Fatalf("Save() error = %v", err)
			}

			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/vpn/v1/logicals" {
					t.Fatalf("unexpected fresh-auth request: %s", r.URL.Path)
				}
				w.WriteHeader(http.StatusUnprocessableEntity)
				_, _ = fmt.Fprint(w, `{"Code":5003}`)
			}))
			defer server.Close()

			client := NewClient(&config.Config{
				APIURL:      server.URL,
				Username:    "audit@example.com",
				Password:    "not-a-real-password",
				SessionFile: file,
			})
			var err error
			if operation == "authenticate" {
				_, err = client.Authenticate()
			} else {
				_, _, err = client.CheckSession()
			}
			if !IsAppVersionError(err) {
				t.Fatalf("%s error = %T %v; want AppVersionError", operation, err, err)
			}
			if _, statErr := os.Stat(file); statErr != nil {
				t.Fatalf("saved session removed after app version rejection: %v", statErr)
			}
			loaded, _, loadErr := NewSessionStore(file).Load("audit@example.com")
			if loadErr != nil || loaded == nil || loaded.RefreshToken != "refresh-old" {
				t.Fatalf("saved session changed: %#v, %v", loaded, loadErr)
			}
		})
	}
}

func TestLoadCachedClientVersionAdoptsOnlyNewer(t *testing.T) {
	restoreVersion := constants.SetClientVersionForTesting("6.2.0")
	defer restoreVersion()

	root := t.TempDir()
	sessionFile := filepath.Join(root, "proton-session.json")
	cacheFile := filepath.Join(root, "proton-client-version.json")

	if err := os.WriteFile(cacheFile, []byte(`{"clientVersion":"6.3.1","updatedAt":"2026-12-06T00:00:00Z"}`), 0o600); err != nil {
		t.Fatalf("WriteFile() error = %v", err)
	}
	LoadCachedClientVersion(sessionFile)
	if got := constants.GetClientVersion(); got != "6.3.1" {
		t.Fatalf("cached version = %q; want 6.3.1", got)
	}

	if err := os.WriteFile(cacheFile, []byte(`{"clientVersion":"6.0.0","updatedAt":"2026-12-06T00:00:00Z"}`), 0o600); err != nil {
		t.Fatalf("WriteFile() error = %v", err)
	}
	LoadCachedClientVersion(sessionFile)
	if got := constants.GetClientVersion(); got != "6.3.1" {
		t.Fatalf("cached downgrade was adopted: %q", got)
	}
}

func TestLoadCachedClientVersionRejectsOversizedFile(t *testing.T) {
	restoreVersion := constants.SetClientVersionForTesting("6.2.0")
	defer restoreVersion()

	root := t.TempDir()
	sessionFile := filepath.Join(root, "proton-session.json")
	payload := `{"clientVersion":"6.9.0","updatedAt":"` + strings.Repeat("x", 5000) + `"}`
	if err := os.WriteFile(filepath.Join(root, "proton-client-version.json"), []byte(payload), 0o600); err != nil {
		t.Fatalf("WriteFile() error = %v", err)
	}
	LoadCachedClientVersion(sessionFile)
	if got := constants.GetClientVersion(); got != "6.2.0" {
		t.Fatalf("oversized cache was adopted: %q", got)
	}
}

func TestLoadCachedClientVersionRejectsSymlinkTarget(t *testing.T) {
	restoreVersion := constants.SetClientVersionForTesting("6.2.0")
	defer restoreVersion()

	root := t.TempDir()
	realFile := filepath.Join(root, "real-version.json")
	if err := os.WriteFile(realFile, []byte(`{"clientVersion":"6.9.0","updatedAt":"2026-12-06T00:00:00Z"}`), 0o600); err != nil {
		t.Fatalf("WriteFile() error = %v", err)
	}
	sessionFile := filepath.Join(root, "proton-session.json")
	if err := os.Symlink(realFile, filepath.Join(root, "proton-client-version.json")); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	LoadCachedClientVersion(sessionFile)
	if got := constants.GetClientVersion(); got != "6.2.0" {
		t.Fatalf("symlinked cache was adopted: %q", got)
	}
}

func TestEffectiveVersionsURL(t *testing.T) {
	restore := SetVersionsURLForTesting("")
	defer restore()

	if got := effectiveVersionsURL(""); got != constants.DefaultVersionsURL {
		t.Fatalf("effectiveVersionsURL(\"\") = %q; want default", got)
	}
	if got := effectiveVersionsURL(constants.DefaultAPIURL); got != constants.DefaultVersionsURL {
		t.Fatalf("effectiveVersionsURL(default) = %q; want default", got)
	}
	if got := effectiveVersionsURL("http://127.0.0.1:12345"); got != "" {
		t.Fatalf("effectiveVersionsURL(mock) = %q; want empty so tests never reach GitHub", got)
	}

	overrideRestore := SetVersionsURLForTesting("http://127.0.0.1:1/versions.yml")
	defer overrideRestore()
	if got := effectiveVersionsURL("http://127.0.0.1:12345"); got != "http://127.0.0.1:1/versions.yml" {
		t.Fatalf("effectiveVersionsURL with override = %q", got)
	}
}

func TestRefreshClientVersionContextDefersCachingUntilCommit(t *testing.T) {
	restoreVersion := constants.SetClientVersionForTesting("6.2.0")
	defer restoreVersion()

	versions := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = fmt.Fprint(w, "version: 6.2.9\n")
	}))
	defer versions.Close()
	restoreURL := SetVersionsURLForTesting(versions.URL)
	defer restoreURL()

	root := t.TempDir()
	sessionFile := filepath.Join(root, "proton-session.json")
	got, healed := RefreshClientVersionContext(context.Background(), versions.Client(), "http://127.0.0.1:12345", sessionFile)
	if !healed || got != "6.2.9" {
		t.Fatalf("RefreshClientVersionContext() = %q, %v; want 6.2.9, true", got, healed)
	}
	if constants.GetClientVersion() != "6.2.9" {
		t.Fatalf("version = %q; want 6.2.9", constants.GetClientVersion())
	}
	cachePath := filepath.Join(root, "proton-client-version.json")
	if _, err := os.Stat(cachePath); !os.IsNotExist(err) {
		t.Fatalf("RefreshClientVersionContext wrote the cache before Proton accepted the version: %v", err)
	}
	CommitClientVersionCache(sessionFile)
	cached, err := os.ReadFile(cachePath)
	if err != nil {
		t.Fatalf("cache file error after commit = %v", err)
	}
	if !strings.Contains(string(cached), "6.2.9") {
		t.Fatalf("cache file = %s; want adopted version", cached)
	}

	if again, healedAgain := RefreshClientVersionContext(context.Background(), versions.Client(), "http://127.0.0.1:12345", sessionFile); healedAgain || again != "" {
		t.Fatalf("second refresh = %q, %v; want no adoption", again, healedAgain)
	}
}

func TestHighestVersionIgnoresAnomalousMajor(t *testing.T) {
	if got := highestVersion("version: 6.3.0\nversion: 9.9.9\n"); got != "6.3.0" {
		t.Fatalf("highestVersion() = %q; want 6.3.0", got)
	}
}

func TestRollbackDeletesPoisonedCacheAndRetriesCompiledBaseline(t *testing.T) {
	restoreVersion := constants.SetClientVersionForTesting("6.2.0")
	defer restoreVersion()

	root := t.TempDir()
	sessionFile := filepath.Join(root, "proton-session.json")
	cachePath := filepath.Join(root, "proton-client-version.json")
	if err := os.WriteFile(cachePath, []byte(`{"clientVersion":"6.9.0","updatedAt":"2026-12-06T00:00:00Z"}`), 0o600); err != nil {
		t.Fatalf("WriteFile() error = %v", err)
	}

	apiServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.Contains(r.Header.Get("x-pm-appversion"), "@6.2.0+") {
			w.WriteHeader(http.StatusUnprocessableEntity)
			_, _ = fmt.Fprint(w, `{"Code":5003}`)
			return
		}
		_, _ = fmt.Fprint(w, `{"Code":1000,"Version":1,"Modulus":"bW9k","ServerEphemeral":"ZXBo","Salt":"c2FsdA==","SRPSession":"c3Jw"}`)
	}))
	defer apiServer.Close()

	versions := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = fmt.Fprint(w, "version: 6.9.0\n")
	}))
	defer versions.Close()
	restoreURL := SetVersionsURLForTesting(versions.URL)
	defer restoreURL()

	client := NewClient(&config.Config{
		APIURL:      apiServer.URL,
		Username:    "synthetic@example.com",
		SessionFile: sessionFile,
	})
	if got := constants.GetClientVersion(); got != "6.9.0" {
		t.Fatalf("cached version was not adopted: %q", got)
	}
	if _, err := client.getAuthInfoContext(context.Background()); err != nil {
		t.Fatalf("getAuthInfoContext() error = %v; want compiled baseline retry to succeed", err)
	}
	if _, err := os.Stat(cachePath); !os.IsNotExist(err) {
		t.Fatalf("poisoned cache still present after rollback: %v", err)
	}
	if got := constants.GetClientVersion(); got != constants.GetCompiledClientVersion() {
		t.Fatalf("version = %q; want compiled baseline %q", got, constants.GetCompiledClientVersion())
	}
}

func TestAuthInfoSelfHealsRetiredAppVersion(t *testing.T) {
	restoreVersion := constants.SetClientVersionForTesting("6.2.0")
	defer restoreVersion()

	var headers []string
	apiServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		header := r.Header.Get("x-pm-appversion")
		headers = append(headers, header)
		if !strings.Contains(header, "@6.9.0+") {
			w.WriteHeader(http.StatusUnprocessableEntity)
			_, _ = fmt.Fprint(w, `{"Code":5003}`)
			return
		}
		_, _ = fmt.Fprint(w, `{"Code":1000,"Version":1,"Modulus":"bW9k","ServerEphemeral":"ZXBo","Salt":"c2FsdA==","SRPSession":"c3Jw"}`)
	}))
	defer apiServer.Close()

	versions := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = fmt.Fprint(w, "version: 6.9.0\n")
	}))
	defer versions.Close()
	restoreURL := SetVersionsURLForTesting(versions.URL)
	defer restoreURL()

	client := NewClient(&config.Config{
		APIURL:      apiServer.URL,
		Username:    "synthetic@example.com",
		SessionFile: filepath.Join(t.TempDir(), "proton-session.json"),
	})
	if _, err := client.getAuthInfoContext(context.Background()); err != nil {
		t.Fatalf("getAuthInfoContext() error = %v", err)
	}
	if len(headers) != 2 || !strings.Contains(headers[1], "@6.9.0+") {
		t.Fatalf("app version headers = %v; want one retry with the refreshed version", headers)
	}
}

func TestCheckSessionSelfHealsRetiredAppVersion(t *testing.T) {
	restoreVersion := constants.SetClientVersionForTesting("6.2.0")
	defer restoreVersion()

	root := t.TempDir()
	sessionFile := filepath.Join(root, "proton-session.json")
	if err := NewSessionStore(sessionFile).Save(auditSession("access", "refresh", 30*24*60*60), "audit@example.com", 30*24*time.Hour); err != nil {
		t.Fatalf("Save() error = %v", err)
	}

	apiServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.Contains(r.Header.Get("x-pm-appversion"), "@6.9.0+") {
			w.WriteHeader(http.StatusUnprocessableEntity)
			_, _ = fmt.Fprint(w, `{"Code":5003}`)
			return
		}
		_, _ = fmt.Fprint(w, `{"Code":1000,"LogicalServers":[]}`)
	}))
	defer apiServer.Close()

	versions := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = fmt.Fprint(w, "version: 6.9.0\n")
	}))
	defer versions.Close()
	restoreURL := SetVersionsURLForTesting(versions.URL)
	defer restoreURL()

	client := NewClient(&config.Config{
		APIURL:      apiServer.URL,
		Username:    "audit@example.com",
		SessionFile: sessionFile,
		JSONOutput:  true,
	})
	session, _, err := client.CheckSession()
	if err != nil || session == nil {
		t.Fatalf("CheckSession() = %#v, %v; want healed session", session, err)
	}
}

func TestRefreshSessionSelfHealsRetiredAppVersion(t *testing.T) {
	restoreVersion := constants.SetClientVersionForTesting("6.2.0")
	defer restoreVersion()

	root := t.TempDir()
	sessionFile := filepath.Join(root, "proton-session.json")
	if err := NewSessionStore(sessionFile).Save(auditSession("access", "refresh", 30*24*60*60), "audit@example.com", 30*24*time.Hour); err != nil {
		t.Fatalf("Save() error = %v", err)
	}

	apiServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.Contains(r.Header.Get("x-pm-appversion"), "@6.9.0+") {
			w.WriteHeader(http.StatusUnprocessableEntity)
			_, _ = fmt.Fprint(w, `{"Code":5003}`)
			return
		}
		_, _ = fmt.Fprint(w, `{"Code":1000,"AccessToken":"access-new","RefreshToken":"refresh-new","UID":"uid-audit","ExpiresIn":3600}`)
	}))
	defer apiServer.Close()

	versions := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = fmt.Fprint(w, "version: 6.9.0\n")
	}))
	defer versions.Close()
	restoreURL := SetVersionsURLForTesting(versions.URL)
	defer restoreURL()

	client := NewClient(&config.Config{
		APIURL:      apiServer.URL,
		Username:    "audit@example.com",
		SessionFile: sessionFile,
		JSONOutput:  true,
	})
	refreshed, err := client.handleSessionRefreshContext(context.Background(), auditSession("access", "refresh", 30*24*60*60), "reason")
	if err != nil || refreshed == nil || refreshed.AccessToken != "access-new" {
		t.Fatalf("handleSessionRefreshContext() = %#v, %v; want healed session", refreshed, err)
	}
}

func containsAll(value string, parts ...string) bool {
	for _, part := range parts {
		if !contains(value, part) {
			return false
		}
	}
	return true
}

func contains(value, part string) bool {
	return len(part) == 0 || (len(value) >= len(part) && indexOf(value, part) >= 0)
}

func indexOf(value, part string) int {
	for i := 0; i+len(part) <= len(value); i++ {
		if value[i:i+len(part)] == part {
			return i
		}
	}
	return -1
}

func TestLoadCachedClientVersionRejectsNonRegularTarget(t *testing.T) {
	restoreVersion := constants.SetClientVersionForTesting("6.2.0")
	defer restoreVersion()

	root := t.TempDir()
	if err := os.Mkdir(filepath.Join(root, "proton-client-version.json"), 0o700); err != nil {
		t.Fatalf("Mkdir() error = %v", err)
	}
	LoadCachedClientVersion(filepath.Join(root, "proton-session.json"))
	if got := constants.GetClientVersion(); got != "6.2.0" {
		t.Fatalf("non-regular cache was adopted: %q", got)
	}
}
