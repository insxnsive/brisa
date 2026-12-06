package vpn

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"testing"

	"github.com/ProtonVPN/go-vpn-lib/ed25519"

	"protonvpn-wg-confgen/internal/api"
	"protonvpn-wg-confgen/internal/auth"
	"protonvpn-wg-confgen/internal/config"
	"protonvpn-wg-confgen/internal/constants"
)

func TestCertificateFeatures(t *testing.T) {
	tests := []struct {
		name               string
		cfg                config.Config
		wantRandomNAT      bool
		wantPortForwarding bool
	}{
		{
			name:          "strict NAT by default",
			wantRandomNAT: true,
		},
		{
			name:          "moderate NAT disables random NAT",
			cfg:           config.Config{ModerateNAT: true},
			wantRandomNAT: false,
		},
		{
			name:               "port forwarding",
			cfg:                config.Config{PortForwarding: true},
			wantRandomNAT:      true,
			wantPortForwarding: true,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			client := NewClient(&tt.cfg, nil)
			features := client.certificateFeatures()

			if got := features["RandomNAT"]; got != tt.wantRandomNAT {
				t.Errorf("RandomNAT = %v, want %v", got, tt.wantRandomNAT)
			}
			if got := features["PortForwarding"]; got != tt.wantPortForwarding {
				t.Errorf("PortForwarding = %v, want %v", got, tt.wantPortForwarding)
			}
		})
	}
}

func TestRequestCertificatePropagatesHumanVerificationChallenge(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnprocessableEntity)
		_, _ = fmt.Fprint(w, `{"Code":9001,"Error":"human verification required","Details":{"HumanVerificationToken":"fresh-challenge","HumanVerificationMethods":["captcha"]}}`)
	}))
	defer server.Close()

	client := NewClient(&config.Config{APIURL: server.URL}, nil)
	_, err := client.requestCertificate(map[string]any{"ClientPublicKey": "synthetic"})
	var hvErr auth.HumanVerificationError
	if !errors.As(err, &hvErr) {
		t.Fatalf("requestCertificate() error = %T %v; want HumanVerificationError", err, err)
	}
	if hvErr.Code != "CAPTCHA_REQUIRED" || !hvErr.Retryable {
		t.Fatalf("human verification classification = %+v", hvErr)
	}
	parsed, parseErr := url.Parse(hvErr.CaptchaURL)
	if parseErr != nil || parsed.Query().Get("Token") != "fresh-challenge" {
		t.Fatalf("captcha URL = %q, parse error = %v", hvErr.CaptchaURL, parseErr)
	}
}

func TestRequestCertificateReplaysSelectedHumanVerificationToCertificateEndpoint(t *testing.T) {
	const solved = "opaque-ownership-token"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if got := r.Header.Get("x-pm-human-verification-token"); got != solved {
			t.Errorf("human verification token header = %q, want solved token", got)
		}
		if got := r.Header.Get("x-pm-human-verification-token-type"); got != "ownership-sms" {
			t.Errorf("human verification type header = %q, want ownership-sms", got)
		}
		_, _ = fmt.Fprint(w, `{"Code":1000,"SerialNumber":"synthetic"}`)
	}))
	defer server.Close()

	client := NewClient(&config.Config{APIURL: server.URL, HVToken: solved, HVMethod: "ownership-sms"}, nil)
	info, err := client.requestCertificate(map[string]any{"ClientPublicKey": "synthetic"})
	if err != nil || info == nil || info.SerialNumber != "synthetic" {
		t.Fatalf("requestCertificate() = %#v, %v; want successful replay", info, err)
	}
}

func TestRequestCertificateRejectsReplayedChallengeWithFreshTypedChallenge(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnprocessableEntity)
		_, _ = fmt.Fprint(w, `{"Code":9001,"Details":{"HumanVerificationToken":"replacement-challenge"}}`)
	}))
	defer server.Close()

	client := NewClient(&config.Config{APIURL: server.URL, HVToken: "old:answer"}, nil)
	_, err := client.requestCertificate(map[string]any{"ClientPublicKey": "synthetic"})
	var hvErr auth.HumanVerificationError
	if !errors.As(err, &hvErr) || hvErr.Code != "CAPTCHA_INVALID" {
		t.Fatalf("requestCertificate() error = %T %v; want CAPTCHA_INVALID", err, err)
	}
	parsed, parseErr := url.Parse(hvErr.CaptchaURL)
	if parseErr != nil || parsed.Query().Get("Token") != "replacement-challenge" {
		t.Fatalf("replacement captcha URL = %q, parse error = %v", hvErr.CaptchaURL, parseErr)
	}
}

func TestRequestCertificateValidatesHTTPStatusBeforeAcceptingSuccessCode(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = fmt.Fprint(w, `{"Code":1000,"SerialNumber":"must-not-be-accepted"}`)
	}))
	defer server.Close()

	client := NewClient(&config.Config{APIURL: server.URL}, nil)
	info, err := client.requestCertificate(map[string]any{"ClientPublicKey": "synthetic"})
	var protocolErr *auth.ProtocolError
	if info != nil || !errors.As(err, &protocolErr) || protocolErr.StatusCode != http.StatusUnauthorized {
		t.Fatalf("requestCertificate() = %#v, %T %v; want HTTP 401 ProtocolError", info, err, err)
	}
}

func TestRequestCertificateClassifiesTemporaryHTTPStatus(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
		_, _ = fmt.Fprint(w, `{"Code":1000}`)
	}))
	defer server.Close()

	client := NewClient(&config.Config{APIURL: server.URL}, nil)
	_, err := client.requestCertificate(map[string]any{"ClientPublicKey": "synthetic"})
	if !auth.IsTemporarySessionError(err) {
		t.Fatalf("requestCertificate() error = %T %v; want TemporarySessionError", err, err)
	}
}

func TestAppVersionCodesReachVPNErrorsWithoutVendorProse(t *testing.T) {
	keyPair, err := ed25519.NewKeyPair()
	if err != nil {
		t.Fatalf("NewKeyPair() error = %v", err)
	}
	const vendorProse = "vendor-specific secret detail"
	for _, code := range []int{auth.CodeAppVersionMissing, auth.CodeAppVersionBad, auth.CodeAPIVersionInvalid} {
		for _, status := range []int{http.StatusUnprocessableEntity, http.StatusOK, http.StatusServiceUnavailable} {
			t.Run(fmt.Sprintf("code_%d_HTTP_%d", code, status), func(t *testing.T) {
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					w.WriteHeader(status)
					switch {
					case r.URL.Path == "/vpn/v1/certificate":
						_, _ = fmt.Fprintf(w, `{"Code":%d,"Error":%q}`, code, vendorProse)
					case strings.HasPrefix(r.URL.Path, "/vpn/v1/certificate/all"):
						_, _ = fmt.Fprintf(w, `{"Code":%d,"Error":%q}`, code, vendorProse)
					case r.URL.Path == "/vpn/v1/logicals":
						_, _ = fmt.Fprintf(w, `{"Code":%d,"Error":%q}`, code, vendorProse)
					case r.URL.Path == "/vpn/v2":
						_, _ = fmt.Fprintf(w, `{"Code":%d,"Error":%q}`, code, vendorProse)
					default:
						_, _ = fmt.Fprintf(w, `{"Code":%d,"Error":%q}`, code, vendorProse)
					}
				}))
				defer server.Close()
				client := NewClient(&config.Config{APIURL: server.URL, Duration: "7d"}, nil)

				checks := map[string]error{}
				_, checks["certificate"] = client.GetCertificate(keyPair)
				_, checks["servers"] = client.GetServers()
				_, checks["plan"] = client.GetAccountPlan()
				_, checks["certificates"] = client.ListCertificates()
				for name, err := range checks {
					if !auth.IsAppVersionError(err) {
						t.Fatalf("%s error = %T %v; want AppVersionError", name, err, err)
					}
					if strings.Contains(err.Error(), vendorProse) {
						t.Fatalf("%s error echoed vendor prose: %v", name, err)
					}
				}
			})
		}
	}
}

func TestNonVersionVPNErrorsDoNotEchoVendorProse(t *testing.T) {
	const vendorProse = "vendor-specific secret detail"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnprocessableEntity)
		switch r.URL.Path {
		case "/vpn/v1/certificate":
			_, _ = fmt.Fprintf(w, `{"Code":8002,"Error":%q}`, vendorProse)
		case "/vpn/v2":
			_, _ = fmt.Fprintf(w, `{"Code":8002,"Error":%q}`, vendorProse)
		case "/vpn/v1/logicals":
			_, _ = fmt.Fprintf(w, `{"Code":8002,"Error":%q}`, vendorProse)
		case "/vpn/v1/certificate/all":
			_, _ = fmt.Fprintf(w, `{"Code":8002,"Error":%q}`, vendorProse)
		}
	}))
	defer server.Close()
	client := NewClient(&config.Config{APIURL: server.URL, Duration: "7d"}, nil)
	keyPair, err := ed25519.NewKeyPair()
	if err != nil {
		t.Fatalf("NewKeyPair() error = %v", err)
	}

	checks := map[string]error{}
	_, checks["certificate"] = client.GetCertificate(keyPair)
	_, checks["plan"] = client.GetAccountPlan()
	_, checks["certificates"] = client.ListCertificates()
	for name, err := range checks {
		if err == nil {
			t.Fatalf("%s unexpectedly succeeded", name)
		}
		if strings.Contains(err.Error(), vendorProse) {
			t.Fatalf("%s error echoed vendor prose: %v", name, err)
		}
	}
}

func TestVPNJSONClassifiesSessionAndTemporaryFailures(t *testing.T) {
	tests := []struct {
		name   string
		status int
		check  func(error) bool
	}{
		{name: "unauthorized", status: http.StatusUnauthorized, check: auth.IsSessionInvalid},
		{name: "forbidden", status: http.StatusForbidden, check: auth.IsSessionInvalid},
		{name: "rate limited", status: http.StatusTooManyRequests, check: auth.IsTemporarySessionError},
		{name: "unavailable", status: http.StatusServiceUnavailable, check: auth.IsTemporarySessionError},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(tt.status)
				_, _ = fmt.Fprint(w, `{"Code":8002}`)
			}))
			defer server.Close()
			client := NewClient(&config.Config{APIURL: server.URL}, &api.Session{AccessToken: "access", UID: "uid"})

			checks := map[string]error{}
			_, checks["servers"] = client.GetServers()
			_, checks["plan"] = client.GetAccountPlan()
			_, checks["certificates"] = client.ListCertificates()
			for name, err := range checks {
				if err == nil || !tt.check(err) {
					t.Fatalf("%s error = %T %v; want typed failure", name, err, err)
				}
			}
		})
	}
}

func TestVPNJSONMapsOtherHTTPStatusesToProtocolError(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusUnprocessableEntity)
		_, _ = fmt.Fprint(w, `{"Code":8002}`)
	}))
	defer server.Close()
	client := NewClient(&config.Config{APIURL: server.URL}, &api.Session{AccessToken: "access", UID: "uid"})

	_, err := client.GetServers()
	var protocolErr *auth.ProtocolError
	if !errors.As(err, &protocolErr) || protocolErr.StatusCode != http.StatusUnprocessableEntity {
		t.Fatalf("GetServers() error = %T %v; want HTTP 422 ProtocolError", err, err)
	}
}

func TestVPNJSONWrapsTransportErrorsAsTemporary(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	url := server.URL
	server.Close()

	client := NewClient(&config.Config{APIURL: url}, &api.Session{AccessToken: "access", UID: "uid"})
	if _, err := client.GetServers(); !auth.IsTemporarySessionError(err) {
		t.Fatalf("GetServers() error = %T %v; want TemporarySessionError", err, err)
	}
}

func TestGetServersSelfHealsRetiredAppVersion(t *testing.T) {
	restoreVersion := constants.SetClientVersionForTesting("6.2.0")
	defer restoreVersion()

	apiServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.Contains(r.Header.Get("x-pm-appversion"), "@6.9.0+") {
			w.WriteHeader(http.StatusUnprocessableEntity)
			_, _ = fmt.Fprint(w, `{"Code":5003}`)
			return
		}
		_, _ = fmt.Fprint(w, `{"Code":1000,"LogicalServers":[{"Name":"node-1"}]}`)
	}))
	defer apiServer.Close()

	versions := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = fmt.Fprint(w, "version: 6.9.0\n")
	}))
	defer versions.Close()
	restoreURL := auth.SetVersionsURLForTesting(versions.URL)
	defer restoreURL()

	client := NewClient(&config.Config{
		APIURL:      apiServer.URL,
		SessionFile: filepath.Join(t.TempDir(), "proton-session.json"),
	}, &api.Session{AccessToken: "access", UID: "uid"})
	servers, err := client.GetServers()
	if err != nil || len(servers) != 1 || servers[0].Name != "node-1" {
		t.Fatalf("GetServers() = %#v, %v; want healed server list", servers, err)
	}
}

func TestVPNBusinessCodesReturnTypedAPIError(t *testing.T) {
	const vendorProse = "vendor-specific secret detail"
	tests := []struct {
		name      string
		operation string
		message   string
		call      func(*Client) error
	}{
		{
			name:      "server list",
			operation: "server list",
			message:   "API returned error code: 8002",
			call: func(c *Client) error {
				_, err := c.GetServers()
				return err
			},
		},
		{
			name:      "account plan",
			operation: "account plan request",
			message:   "account plan request failed, code: 8002",
			call: func(c *Client) error {
				_, err := c.GetAccountPlan()
				return err
			},
		},
		{
			name:      "certificate list",
			operation: "list certificates",
			message:   "list certificates failed, code: 8002",
			call: func(c *Client) error {
				_, err := c.ListCertificates()
				return err
			},
		},
		{
			name:      "certificate request",
			operation: "certificate request",
			message:   "certificate request failed, code: 8002",
			call: func(c *Client) error {
				_, err := c.requestCertificate(map[string]any{"ClientPublicKey": "synthetic"})
				return err
			},
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				_, _ = fmt.Fprintf(w, `{"Code":8002,"Error":%q}`, vendorProse)
			}))
			defer server.Close()

			client := NewClient(&config.Config{APIURL: server.URL}, &api.Session{AccessToken: "access", UID: "uid"})
			err := tt.call(client)
			var apiErr *APIError
			if !errors.As(err, &apiErr) {
				t.Fatalf("error = %T %v; want *APIError", err, err)
			}
			if apiErr.Code != 8002 || apiErr.Operation != tt.operation {
				t.Fatalf("APIError = %+v; want operation %q and code 8002", apiErr, tt.operation)
			}
			if err.Error() != tt.message {
				t.Fatalf("message = %q; want %q", err.Error(), tt.message)
			}
			if strings.Contains(err.Error(), vendorProse) {
				t.Fatalf("APIError echoed vendor prose: %v", err)
			}
		})
	}
}
