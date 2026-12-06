package main

import (
	"errors"
	"fmt"
	"net/http"
	"testing"

	"protonvpn-wg-confgen/internal/auth"
	"protonvpn-wg-confgen/internal/vpn"
)

func TestJSONErrorResponseClassifiesAuthenticationFailures(t *testing.T) {
	tests := []struct {
		name string
		err  error
		code string
	}{
		{name: "two factor required", err: fmt.Errorf("authentication failed: %w", auth.ErrTwoFactorRequired), code: "TWO_FACTOR_REQUIRED"},
		{name: "two factor invalid", err: &auth.TwoFactorError{Code: 9100}, code: "TWO_FACTOR_INVALID"},
		{name: "invalid credentials", err: &auth.InvalidCredentialsError{Code: 8002}, code: "INVALID_CREDENTIALS"},
		{name: "app version", err: &auth.AppVersionError{Code: auth.CodeAppVersionBad}, code: "APP_VERSION_UNSUPPORTED"},
		{name: "temporary", err: &auth.TemporarySessionError{Operation: "authentication"}, code: "NETWORK_ERROR"},
		{name: "session persistence", err: &auth.SessionPersistenceError{Err: errors.New("Access denied")}, code: "SESSION_PERSISTENCE"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			response := jsonErrorResponse(tt.err)
			if got := response["code"]; got != tt.code {
				t.Fatalf("code = %v, want %s", got, tt.code)
			}
			if response["success"] != false {
				t.Fatalf("success = %v, want false", response["success"])
			}
		})
	}
}

func TestJSONErrorResponseCarriesCountryUnavailable(t *testing.T) {
	response := jsonErrorResponse(&vpn.CountryUnavailableError{Countries: []string{"IS"}})
	if response["code"] != "COUNTRY_UNAVAILABLE" || response["retryable"] != false {
		t.Fatalf("response = %v; want COUNTRY_UNAVAILABLE retryable=false", response)
	}
	if response["error"] != "no suitable servers found for countries: [IS]" {
		t.Fatalf("error = %v; want the unchanged helper wording", response["error"])
	}
}

func TestJSONErrorResponseDoesNotExposeWrappedCredentialDetail(t *testing.T) {
	const secret = "senha-super-secreta"
	wrapped := fmt.Errorf("authentication failed: %w", &auth.InvalidCredentialsError{Code: 8002})
	if errors.Is(wrapped, auth.ErrTwoFactorRequired) {
		t.Fatal("invalid credential unexpectedly matched 2FA sentinel")
	}
	response := jsonErrorResponse(wrapped)
	if response["error"] == secret {
		t.Fatal("response unexpectedly exposed credential detail")
	}
}

func TestJSONErrorResponsePreservesWrappedCertificateChallenge(t *testing.T) {
	wrapped := fmt.Errorf("failed to get VPN certificate: %w", auth.HumanVerificationError{
		Code:       "CAPTCHA_REQUIRED",
		CaptchaURL: "https://vpn-api.proton.me/core/v4/captcha?Token=synthetic",
		Retryable:  true,
		Message:    "human verification required",
	})
	response := jsonErrorResponse(wrapped)
	if response["code"] != "CAPTCHA_REQUIRED" || response["retryable"] != true {
		t.Fatalf("response = %v; want retryable CAPTCHA_REQUIRED", response)
	}
	if response["captchaUrl"] != "https://vpn-api.proton.me/core/v4/captcha?Token=synthetic" {
		t.Fatalf("captchaUrl = %v", response["captchaUrl"])
	}
}

func TestJSONErrorResponseClassifiesInvalidSession(t *testing.T) {
	tests := []struct {
		name string
		err  error
	}{
		{name: "session invalid", err: &auth.SessionInvalidError{StatusCode: http.StatusUnauthorized}},
		{name: "protocol unauthorized", err: &auth.ProtocolError{Operation: "session verification", StatusCode: http.StatusUnauthorized}},
		{name: "protocol forbidden", err: &auth.ProtocolError{Operation: "session verification", StatusCode: http.StatusForbidden}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			response := jsonErrorResponse(tt.err)
			if response["code"] != "INVALID_SESSION" || response["retryable"] != false {
				t.Fatalf("response = %v; want INVALID_SESSION retryable=false", response)
			}
		})
	}
}

func TestJSONErrorResponseKeepsNonAuthProtocolErrorsUncoded(t *testing.T) {
	response := jsonErrorResponse(&auth.ProtocolError{Operation: "session verification", StatusCode: http.StatusUnprocessableEntity})
	if _, ok := response["code"]; ok {
		t.Fatalf("response = %v; want no code for a non-auth protocol failure", response)
	}
}

func TestJSONErrorResponseClassifiesConfigurationAndLegacyAuthErrors(t *testing.T) {
	response := jsonErrorResponse(&vpn.APIError{Operation: "server list", Code: 8002})
	if response["code"] != "CONFIGURATION_ERROR" || response["retryable"] != false {
		t.Fatalf("APIError response = %v; want CONFIGURATION_ERROR retryable=false", response)
	}

	response = jsonErrorResponse(auth.NewError(10002))
	if response["code"] != "INVALID_CREDENTIALS" || response["retryable"] != false {
		t.Fatalf("auth.Error response = %v; want INVALID_CREDENTIALS retryable=false", response)
	}
}
