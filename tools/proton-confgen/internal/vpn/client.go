// Package vpn manages VPN certificate generation and server interactions.
package vpn

import (
	"context"
	"fmt"
	"net/http"
	"time"

	"protonvpn-wg-confgen/internal/api"
	"protonvpn-wg-confgen/internal/auth"
	"protonvpn-wg-confgen/internal/config"
	"protonvpn-wg-confgen/internal/constants"
	"protonvpn-wg-confgen/internal/timeutil"

	"github.com/ProtonVPN/go-vpn-lib/ed25519"
)

// Client handles VPN operations
type Client struct {
	config     *config.Config
	session    *api.Session
	httpClient *http.Client
}

// NewClient creates a new VPN client
func NewClient(cfg *config.Config, session *api.Session) *Client {
	return &Client{
		config:     cfg,
		session:    session,
		httpClient: &http.Client{Timeout: 10 * time.Second},
	}
}

// doJSONWithStatus performs an authenticated request and decodes the JSON
// response into out. It is retained for the certificate endpoint, which has its
// own app version, captcha and status handling.
func (c *Client) doJSONWithStatus(method, url string, body, out any, humanVerification bool) (int, error) {
	req, err := api.NewRequest(method, url, body, c.session)
	if err != nil {
		return 0, err
	}
	if humanVerification {
		api.SetHumanVerification(req, c.config.HVToken, c.config.HumanVerificationMethod())
	}
	return api.DoWithStatus(c.httpClient, req, out)
}

// APIError is a typed Proton business-code failure. Its message stays
// identical to the historical wording and never includes server prose.
type APIError struct {
	Operation string
	Code      int
}

func (e *APIError) Error() string {
	if e == nil {
		return "Proton API request failed"
	}
	switch e.Operation {
	case "certificate request":
		return fmt.Sprintf("certificate request failed, code: %d", e.Code)
	case "server list":
		return fmt.Sprintf("API returned error code: %d", e.Code)
	case "account plan request":
		return fmt.Sprintf("account plan request failed, code: %d", e.Code)
	case "list certificates":
		return fmt.Sprintf("list certificates failed, code: %d", e.Code)
	default:
		return fmt.Sprintf("Proton %s failed, code: %d", e.Operation, e.Code)
	}
}

// commitAcceptedVersion persists the runtime version only after Proton
// answered with it, never on a transport failure or a version rejection.
func (c *Client) commitAcceptedVersion() {
	if c.config.SessionFile == "" {
		return
	}
	if constants.GetClientVersion() == constants.GetCompiledClientVersion() {
		return
	}
	auth.CommitClientVersionCache(c.config.SessionFile)
}

// doVPNRequestOnce performs one authenticated request and decodes the response.
func (c *Client) doVPNRequestOnce(ctx context.Context, method, url string, body, out any) (int, error) {
	req, err := api.NewRequest(method, url, body, c.session)
	if err != nil {
		return 0, err
	}
	if ctx != nil {
		req = req.WithContext(ctx)
	}
	return api.DoWithStatus(c.httpClient, req, out)
}

// responseCode returns the decoded Proton envelope code so the caller can
// classify failures that arrive with a non-2xx status.
func responseCode(out any) int {
	switch v := out.(type) {
	case *api.VPNInfo:
		return v.Code
	case *api.LogicalsResponse:
		return v.Code
	case *api.VPNSettingsResponse:
		return v.Code
	case *api.CertListResponse:
		return v.Code
	default:
		return 0
	}
}

func resetVPNResponse(out any) {
	switch v := out.(type) {
	case *api.VPNInfo:
		*v = api.VPNInfo{}
	case *api.LogicalsResponse:
		*v = api.LogicalsResponse{}
	case *api.VPNSettingsResponse:
		*v = api.VPNSettingsResponse{}
	case *api.CertListResponse:
		*v = api.CertListResponse{}
	}
}

// doVPNJSON performs a VPN API request with typed failure classification. A
// retired app version is retried once after adopting a newer published version.
// Transport and JSON failures become retryable temporary errors, HTTP 401/403
// become invalid-session errors, and any other non-2xx status becomes a
// protocol error, so callers never see an untyped UNKNOWN.
func (c *Client) doVPNJSON(ctx context.Context, method, url string, body, out any, operation string) error {
	doOnce := func() (int, error) {
		return c.doVPNRequestOnce(ctx, method, url, body, out)
	}

	status, err := doOnce()
	if err == nil && auth.IsAppVersionCode(responseCode(out)) {
		if _, healed := auth.RefreshClientVersionContext(ctx, c.httpClient, c.config.APIURL, c.config.SessionFile); healed {
			resetVPNResponse(out)
			status, err = doOnce()
		}
	}
	if err != nil {
		return &auth.TemporarySessionError{Err: err, Operation: operation}
	}
	code := responseCode(out)
	if auth.IsAppVersionCode(code) {
		if constants.GetClientVersion() != constants.GetCompiledClientVersion() {
			auth.DeleteClientVersionCache(c.config.SessionFile)
			constants.ResetToCompiledClientVersion()
			resetVPNResponse(out)
			status, err = doOnce()
			if err != nil {
				return &auth.TemporarySessionError{Err: err, Operation: operation}
			}
			code = responseCode(out)
		}
		if auth.IsAppVersionCode(code) {
			return &auth.AppVersionError{Code: code}
		}
	}
	c.commitAcceptedVersion()
	switch {
	case status == http.StatusUnauthorized || status == http.StatusForbidden:
		return &auth.SessionInvalidError{StatusCode: status}
	case status == http.StatusRequestTimeout || status == http.StatusTooEarly || status == http.StatusTooManyRequests || status >= 500:
		return &auth.TemporarySessionError{Err: fmt.Errorf("HTTP %d", status), Operation: operation}
	case status < 200 || status >= 300:
		return &auth.ProtocolError{Operation: operation, StatusCode: status}
	}
	if code != 0 && !constants.IsSuccessCode(code) {
		return &APIError{Operation: operation, Code: code}
	}
	return nil
}

// requestCertificate posts a certificate request and validates the response code.
func (c *Client) requestCertificate(certReq map[string]any) (*api.VPNInfo, error) {
	var vpnInfo api.VPNInfo
	status, err := c.doJSONWithStatus(http.MethodPost, c.config.APIURL+constants.CertificatePath, certReq, &vpnInfo, true)
	if err != nil {
		return nil, &auth.TemporarySessionError{Err: err, Operation: "certificate request"}
	}

	if auth.IsAppVersionCode(vpnInfo.Code) {
		if _, healed := auth.RefreshClientVersionContext(context.Background(), c.httpClient, c.config.APIURL, c.config.SessionFile); healed {
			vpnInfo = api.VPNInfo{}
			status, err = c.doJSONWithStatus(http.MethodPost, c.config.APIURL+constants.CertificatePath, certReq, &vpnInfo, true)
			if err != nil {
				return nil, &auth.TemporarySessionError{Err: err, Operation: "certificate request"}
			}
		}
		if auth.IsAppVersionCode(vpnInfo.Code) && constants.GetClientVersion() != constants.GetCompiledClientVersion() {
			auth.DeleteClientVersionCache(c.config.SessionFile)
			constants.ResetToCompiledClientVersion()
			vpnInfo = api.VPNInfo{}
			status, err = c.doJSONWithStatus(http.MethodPost, c.config.APIURL+constants.CertificatePath, certReq, &vpnInfo, true)
			if err != nil {
				return nil, &auth.TemporarySessionError{Err: err, Operation: "certificate request"}
			}
		}
		if auth.IsAppVersionCode(vpnInfo.Code) {
			return nil, &auth.AppVersionError{Code: vpnInfo.Code}
		}
	}
	c.commitAcceptedVersion()
	if vpnInfo.Code == auth.CodeCaptchaRequired {
		return nil, auth.NewHumanVerificationError(vpnInfo.Details, c.config.APIURL, c.config.HVToken != "")
	}
	if status == http.StatusRequestTimeout || status == http.StatusTooEarly || status == http.StatusTooManyRequests || status >= 500 {
		return nil, &auth.TemporarySessionError{Err: fmt.Errorf("HTTP %d", status), Operation: "certificate request"}
	}
	if status < 200 || status >= 300 {
		return nil, &auth.ProtocolError{Operation: "certificate request", StatusCode: status}
	}

	if !constants.IsSuccessCode(vpnInfo.Code) {
		return nil, &APIError{Operation: "certificate request", Code: vpnInfo.Code}
	}

	return &vpnInfo, nil
}

// GetCertificate generates a VPN certificate
func (c *Client) GetCertificate(keyPair *ed25519.KeyPair) (*api.VPNInfo, error) {
	publicKeyPEM, err := keyPair.PublicKeyPKIXPem()
	if err != nil {
		return nil, fmt.Errorf("failed to get public key PEM: %w", err)
	}

	durationStr, err := timeutil.ParseToMinutes(c.config.Duration)
	if err != nil {
		return nil, fmt.Errorf("failed to parse duration: %w", err)
	}

	// Build certificate request matching official ProtonVPN API format
	// Feature keys from: python-proton-vpn-api-core/proton/vpn/session/fetcher.py
	certReq := map[string]any{
		"ClientPublicKey":     publicKeyPEM,
		"ClientPublicKeyMode": constants.PublicKeyMode,
		"Duration":            durationStr,
		"Features":            c.certificateFeatures(),
	}

	// When NoSave is set, omit Mode and DeviceName so the cert is session-only
	// and won't appear in the ProtonVPN dashboard.
	if !c.config.NoSave {
		certReq["Mode"] = constants.CertMode // "persistent"
		certReq["DeviceName"] = c.deviceName()
	}

	return c.requestCertificate(certReq)
}

// RenewCertificate renews an existing persistent certificate by reusing its public key.
// Unlike GetCertificate, this does not generate a new key pair and sends Renew: true.
func (c *Client) RenewCertificate(publicKeyPEM, deviceName string) (*api.VPNInfo, error) {
	durationStr, err := timeutil.ParseToMinutes(c.config.Duration)
	if err != nil {
		return nil, fmt.Errorf("failed to parse duration: %w", err)
	}

	return c.requestCertificate(map[string]any{
		"ClientPublicKey":     publicKeyPEM,
		"ClientPublicKeyMode": constants.PublicKeyMode,
		"Mode":                constants.CertMode,
		"DeviceName":          deviceName,
		"Duration":            durationStr,
		"Features":            c.certificateFeatures(),
		"Renew":               true,
	})
}

// GetServers fetches the list of VPN servers
func (c *Client) GetServers() ([]api.LogicalServer, error) {
	var response api.LogicalsResponse
	if err := c.doVPNJSON(context.Background(), http.MethodGet, c.config.APIURL+constants.LogicalsPath, nil, &response, "server list"); err != nil {
		return nil, err
	}

	return response.LogicalServers, nil
}

// GetAccountPlan fetches the account plan from the authenticated VPN settings
// endpoint. It deliberately does not request a certificate or open a tunnel:
// plan classification is an account API concern, independent of route reachability.
func (c *Client) GetAccountPlan() (*api.AccountPlan, error) {
	var response api.VPNSettingsResponse
	if err := c.doVPNJSON(context.Background(), http.MethodGet, c.config.APIURL+constants.VPNSettingsPath, nil, &response, "account plan request"); err != nil {
		return nil, err
	}

	if response.VPN == nil || response.VPN.MaxTier == nil {
		return nil, fmt.Errorf("account plan response did not include VPN.MaxTier")
	}
	if *response.VPN.MaxTier < 0 {
		return nil, fmt.Errorf("account plan response included an invalid MaxTier")
	}

	return &api.AccountPlan{
		MaxTier:   *response.VPN.MaxTier,
		PlanName:  response.VPN.PlanName,
		PlanTitle: response.VPN.PlanTitle,
	}, nil
}

// ListCertificates fetches all persistent certificates on the account, paginating via BeginID.
func (c *Client) ListCertificates() ([]api.VPNCertificate, error) {
	const pageSize = 50
	var all []api.VPNCertificate
	var beginID string

	for {
		u := fmt.Sprintf("%s%s/all?Mode=%s&Limit=%d", c.config.APIURL, constants.CertificatePath, constants.CertMode, pageSize)
		if beginID != "" {
			u += "&BeginID=" + beginID
		}

		var page api.CertListResponse
		if err := c.doVPNJSON(context.Background(), http.MethodGet, u, nil, &page, "list certificates"); err != nil {
			return nil, err
		}

		all = append(all, page.Certificates...)
		if len(page.Certificates) < pageSize {
			break
		}
		beginID = page.Certificates[len(page.Certificates)-1].SerialNumber
	}

	return all, nil
}

// deviceName returns the configured device name, generating one if unset.
func (c *Client) deviceName() string {
	if c.config.DeviceName != "" {
		return c.config.DeviceName
	}
	return fmt.Sprintf("WireGuard-%s-%d", c.config.Username, time.Now().Unix())
}

func (c *Client) certificateFeatures() map[string]any {
	return map[string]any{
		"NetShieldLevel": 0,
		// Proton's API field is inverted: RandomNAT=false enables Moderate NAT.
		"RandomNAT":      !c.config.ModerateNAT,
		"PortForwarding": c.config.PortForwarding,
		"SplitTCP":       c.config.EnableAccelerator,
	}
}
