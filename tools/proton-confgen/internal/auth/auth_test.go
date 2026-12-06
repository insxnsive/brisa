package auth

import (
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"protonvpn-wg-confgen/internal/api"
	"protonvpn-wg-confgen/internal/config"
	"protonvpn-wg-confgen/internal/constants"
)

const usernameField = "Username"

// TestSendAuthRequestHumanVerification checks that -hv-token reaches the /auth
// request as the headers Proton expects, and is absent when unset.
func TestSendAuthRequestHumanVerification(t *testing.T) {
	tests := []struct {
		name      string
		hvToken   string
		hvMethod  string
		wantToken string
		wantType  string
	}{
		{name: "unset"},
		{name: "set", hvToken: "TOKEN-XYZ", wantToken: "TOKEN-XYZ", wantType: "captcha"},
		{name: "ownership email", hvToken: "OPAQUE-TOKEN", hvMethod: "ownership-email", wantToken: "OPAQUE-TOKEN", wantType: "ownership-email"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			var gotToken, gotType string
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				gotToken = r.Header.Get("x-pm-human-verification-token")
				gotType = r.Header.Get("x-pm-human-verification-token-type")
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"Code":1000,"AccessToken":"synthetic-access","UID":"synthetic-uid","ExpiresIn":3600}`))
			}))
			defer srv.Close()

			c := NewClient(&config.Config{APIURL: srv.URL, HVToken: tt.hvToken, HVMethod: tt.hvMethod})
			if _, err := c.sendAuthRequest(map[string]any{usernameField: "u"}); err != nil {
				t.Fatalf("sendAuthRequest: %v", err)
			}

			if gotToken != tt.wantToken {
				t.Errorf("token header = %q, want %q", gotToken, tt.wantToken)
			}
			if gotType != tt.wantType {
				t.Errorf("token type header = %q, want %q", gotType, tt.wantType)
			}
		})
	}
}

// TestCaptchaError checks that a 9001 response is structured without leaking
// the challenge token into diagnostics.
func TestCaptchaError(t *testing.T) {
	session := &api.Session{Code: 9001}
	session.Details.HumanVerificationMethods = []string{constants.HVMethodCaptcha}
	session.Details.HumanVerificationToken = "tok-123"

	err := captchaError(session, "https://vpn-api.proton.me", false)
	hv, ok := err.(HumanVerificationError)
	if !ok {
		t.Fatalf("captcha error type = %T", err)
	}
	if hv.Code != "CAPTCHA_REQUIRED" || hv.CaptchaURL != "https://vpn-api.proton.me/core/v4/captcha?Token=tok-123" {
		t.Fatalf("unexpected challenge: %+v", hv)
	}
	if strings.Contains(hv.Message, "tok-123") {
		t.Fatal("challenge leaked into message")
	}

	// A resposta rejeitada traz um desafio novo; a GUI precisa dessa URL para
	// reabrir o CAPTCHA sem pedir que o usuário copie tokens manualmente.
	invalid := captchaError(session, "https://vpn-api.proton.me", true).(HumanVerificationError)
	if invalid.Code != "CAPTCHA_INVALID" || invalid.CaptchaURL == "" {
		t.Fatalf("invalid replay should offer a fresh challenge: %+v", invalid)
	}

	// With no token there is nothing to replay, so do not advertise the flag.
	bare := &api.Session{Code: 9001}
	if err := captchaError(bare, "https://vpn-api.proton.me", true); err.(HumanVerificationError).Code != "CAPTCHA_INVALID" {
		t.Fatal("replayed captcha should be invalid")
	}
}

func TestHumanVerificationErrorSelectsOfferedMethod(t *testing.T) {
	tests := []struct {
		name      string
		methods   []string
		wantURL   string
		wantCode  string
		wantRetry bool
	}{
		{
			name:      "ownership only",
			methods:   []string{"ownership-email", "ownership-sms"},
			wantURL:   "https://verify.proton.me/?token=opaque%2Ftoken%3Fvalue&methods=ownership-email%2Cownership-sms&embed=1&vpn=1",
			wantCode:  "CAPTCHA_REQUIRED",
			wantRetry: true,
		},
		{
			name:      "captcha offered",
			methods:   []string{"ownership-email", "captcha"},
			wantURL:   "https://vpn-api.proton.me/core/v4/captcha?Token=opaque%2Ftoken%3Fvalue",
			wantCode:  "CAPTCHA_REQUIRED",
			wantRetry: true,
		},
		{
			name:      "methods absent keeps legacy captcha",
			wantURL:   "https://vpn-api.proton.me/core/v4/captcha?Token=opaque%2Ftoken%3Fvalue",
			wantCode:  "CAPTCHA_REQUIRED",
			wantRetry: true,
		},
		{
			name:     "unsupported explicit methods",
			methods:  []string{"security-key"},
			wantCode: "HUMAN_VERIFICATION_UNSUPPORTED",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			err := NewHumanVerificationError(api.ErrorDetails{
				HumanVerificationToken:   "opaque/token?value",
				HumanVerificationMethods: tt.methods,
			}, "https://vpn-api.proton.me", false)
			hv := err.(HumanVerificationError)
			if hv.CaptchaURL != tt.wantURL || hv.Code != tt.wantCode || hv.Retryable != tt.wantRetry {
				t.Fatalf("challenge = %+v; want URL %q, code %q, retryable %v", hv, tt.wantURL, tt.wantCode, tt.wantRetry)
			}
			if tt.wantCode == "HUMAN_VERIFICATION_UNSUPPORTED" && !strings.Contains(strings.ToLower(hv.Message), "suport") {
				t.Fatalf("unsupported method error is unclear: %q", hv.Message)
			}
		})
	}
}

func TestGetAuthInfoSendsHumanVerificationAndMaps9001(t *testing.T) {
	apiServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if got := r.Header.Get("x-pm-human-verification-token"); got != "solved-token" {
			t.Errorf("human verification token header = %q, want solved-token", got)
		}
		if got := r.Header.Get("x-pm-human-verification-token-type"); got != "captcha" {
			t.Errorf("human verification type header = %q, want captcha", got)
		}
		w.WriteHeader(http.StatusUnprocessableEntity)
		_, _ = w.Write([]byte(`{"Code":9001,"Details":{"HumanVerificationToken":"challenge","HumanVerificationMethods":["captcha"]}}`))
	}))
	defer apiServer.Close()

	client := NewClient(&config.Config{APIURL: apiServer.URL, Username: "synthetic@example.com", HVToken: "solved-token"})
	_, err := client.getAuthInfoContext(t.Context())
	hv, ok := err.(HumanVerificationError)
	if !ok {
		t.Fatalf("getAuthInfoContext() error = %T %v; want HumanVerificationError", err, err)
	}
	if hv.Code != "CAPTCHA_INVALID" || !strings.Contains(hv.CaptchaURL, "Token=challenge") {
		t.Fatalf("challenge = %+v; want CAPTCHA_INVALID for the replayed challenge", hv)
	}
}

func TestEnsurePasswordNeverReadsStdinInJSONMode(t *testing.T) {
	tests := []struct {
		name      string
		loginOnly bool
		check     func(error) bool
	}{
		{name: "login only", loginOnly: true, check: IsInvalidCredentials},
		{name: "non login", loginOnly: false, check: IsSessionInvalid},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			client := NewClient(&config.Config{JSONOutput: true, LoginOnly: tt.loginOnly})
			err := client.ensurePassword()
			if err == nil || !tt.check(err) {
				t.Fatalf("ensurePassword() error = %T %v; want typed failure", err, err)
			}
		})
	}
}

func TestEnsurePasswordNeverReadsPipedStdin(t *testing.T) {
	original := os.Stdin
	reader, writer, err := os.Pipe()
	if err != nil {
		t.Fatalf("os.Pipe() error = %v", err)
	}
	os.Stdin = reader
	defer func() {
		os.Stdin = original
		_ = reader.Close()
		_ = writer.Close()
	}()

	client := NewClient(&config.Config{LoginOnly: false})
	if err := client.ensurePassword(); !IsSessionInvalid(err) {
		t.Fatalf("ensurePassword() error = %T %v; want SessionInvalidError", err, err)
	}
}

func TestEnsureUsernameNeverReadsStdinInJSONMode(t *testing.T) {
	tests := []struct {
		name      string
		loginOnly bool
		check     func(error) bool
	}{
		{name: "login only", loginOnly: true, check: IsInvalidCredentials},
		{name: "non login", loginOnly: false, check: IsSessionInvalid},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			client := NewClient(&config.Config{JSONOutput: true, LoginOnly: tt.loginOnly})
			err := client.ensureUsername()
			if err == nil || !tt.check(err) {
				t.Fatalf("ensureUsername() error = %T %v; want typed failure", err, err)
			}
		})
	}
}

func TestEnsureUsernameNeverReadsPipedStdin(t *testing.T) {
	original := os.Stdin
	reader, writer, err := os.Pipe()
	if err != nil {
		t.Fatalf("os.Pipe() error = %v", err)
	}
	os.Stdin = reader
	defer func() {
		os.Stdin = original
		_ = reader.Close()
		_ = writer.Close()
	}()

	client := NewClient(&config.Config{LoginOnly: false})
	if err := client.ensureUsername(); !IsSessionInvalid(err) {
		t.Fatalf("ensureUsername() error = %T %v; want SessionInvalidError", err, err)
	}
}
