package vpn

import (
	"cmp"
	"encoding/base64"
	"errors"
	"fmt"
	"math"
	"net/netip"
	"slices"
	"strings"
	"time"

	"protonvpn-wg-confgen/internal/api"
	"protonvpn-wg-confgen/internal/config"
	"protonvpn-wg-confgen/internal/constants"
)

// ServerSelector handles server selection logic
type ServerSelector struct {
	config     *config.Config
	manualPing func(string, time.Duration) int
}

// NewServerSelector creates a new server selector
func NewServerSelector(cfg *config.Config) *ServerSelector {
	return &ServerSelector{config: cfg, manualPing: ProbePing}
}

// EligibleServers returns the online servers matching the configured filters,
// preserving input order. An empty country list matches every country, which is
// what the listing mode uses; selection always has at least one country set.
// With AllowFreeFallback, a paid pass runs first and Free servers are used only
// in countries whose paid pass found no eligible route.
func EligibleServers(cfg *config.Config, servers []api.LogicalServer) []api.LogicalServer {
	if !cfg.AllowFreeFallback || cfg.FreeOnly {
		return eligibleServersForTier(cfg, servers, cfg.FreeOnly)
	}
	filtered := eligibleServersForTier(cfg, servers, false)
	if len(cfg.Countries) == 0 {
		if len(filtered) == 0 {
			filtered = eligibleServersForTier(cfg, servers, true)
		}
		return filtered
	}
	paidCountries := make(map[string]struct{}, len(filtered))
	for i := range filtered {
		paidCountries[filtered[i].ExitCountry] = struct{}{}
	}
	for i := range servers {
		if servers[i].Tier != api.TierFree {
			continue
		}
		if _, paid := paidCountries[servers[i].ExitCountry]; paid {
			continue
		}
		if isEligibleWithTier(cfg, &servers[i], true) {
			filtered = append(filtered, servers[i])
		}
	}
	return filtered
}

func eligibleServersForTier(cfg *config.Config, servers []api.LogicalServer, freeOnly bool) []api.LogicalServer {
	filtered := make([]api.LogicalServer, 0, len(servers))
	for i := range servers {
		if isEligibleWithTier(cfg, &servers[i], freeOnly) {
			filtered = append(filtered, servers[i])
		}
	}
	return filtered
}

func isEligible(cfg *config.Config, server *api.LogicalServer) bool {
	return isEligibleWithTier(cfg, server, cfg.FreeOnly)
}

func isEligibleWithTier(cfg *config.Config, server *api.LogicalServer, freeOnly bool) bool {
	if server.Status != constants.StatusOnline || len(server.Servers) == 0 {
		return false
	}
	// Free tier is opt-in: -free-only selects it exclusively, otherwise it is excluded
	// unless the caller asked for a paid-first Free fallback.
	if freeOnly != (server.Tier == api.TierFree) {
		return false
	}
	// Exclusions are about the physical path, so a Smart Routing host counts too:
	// a BR-hosted server labelled SV still puts the traffic back in Brazil.
	if isExcludedCountry(cfg.ExcludedCountries, server.ExitCountry) ||
		isExcludedCountry(cfg.ExcludedCountries, server.HostCountry) {
		return false
	}
	if len(cfg.Countries) > 0 && !slices.Contains(cfg.Countries, server.ExitCountry) {
		return false
	}
	// The P2P filter does not apply to Secure Core or Free tier selections.
	if cfg.P2PServersOnly && !cfg.SecureCoreOnly && !freeOnly && server.Features&api.FeatureP2P == 0 {
		return false
	}
	return !cfg.SecureCoreOnly || server.Features&api.FeatureSecureCore != 0
}

// isExcludedCountry compares a server country with the configured exclusions,
// ignoring case and surrounding space. An empty country never matches.
func isExcludedCountry(excluded []string, country string) bool {
	country = strings.TrimSpace(country)
	if country == "" {
		return false
	}
	for _, value := range excluded {
		if strings.EqualFold(strings.TrimSpace(value), country) {
			return true
		}
	}
	return false
}

// isSmartRouting reports a Proton Smart Routing location: the entry host sits in
// a different country than the advertised exit. Those hosts can be physically
// far from their label, and can defeat an exit-country exclusion.
func isSmartRouting(server *api.LogicalServer) bool {
	if server == nil {
		return false
	}
	host := strings.TrimSpace(server.HostCountry)
	return host != "" && !strings.EqualFold(host, strings.TrimSpace(server.ExitCountry))
}

// withoutSmartRouting removes Smart Routing locations for automatic selection.
// If that would leave nothing, the input is returned unchanged so the rule can
// never turn a workable scan into "no servers".
func withoutSmartRouting(servers []api.LogicalServer) []api.LogicalServer {
	filtered := make([]api.LogicalServer, 0, len(servers))
	for i := range servers {
		if !isSmartRouting(&servers[i]) {
			filtered = append(filtered, servers[i])
		}
	}
	if len(filtered) == 0 {
		return servers
	}
	return filtered
}

// SelectBest selects the best server based on configuration
func (s *ServerSelector) SelectBest(servers []api.LogicalServer) (*api.LogicalServer, error) {
	server, _, err := s.SelectBestWithPing(servers)
	return server, err
}

// SelectBestWithPing selects the best server, factoring in real-time ping if AutoPing is enabled.
func (s *ServerSelector) SelectBestWithPing(servers []api.LogicalServer) (*api.LogicalServer, int, error) {
	// If a specific server is requested, find it by exact name match
	if s.config.ServerName != "" {
		for i := range servers {
			if servers[i].Name == s.config.ServerName && servers[i].Status == constants.StatusOnline {
				phys := GetBestPhysicalServer(&servers[i])
				pingMs := 0
				if phys != nil && s.config.AutoPing {
					pingMs = ProbePing(phys.EntryIP, 1200*time.Millisecond)
				}
				return &servers[i], pingMs, nil
			}
		}
		return nil, 0, fmt.Errorf("server %q not found or offline", s.config.ServerName)
	}

	filtered := EligibleServers(s.config, servers)

	if s.config.Debug {
		s.printDebugServerList(filtered)
	}

	if len(filtered) == 0 {
		return nil, 0, s.buildNoServersError()
	}

	// Automatic selection treats a mislabelled Smart Routing host as ineligible;
	// an explicit country or server request keeps it, because the user asked for
	// that label. The fallback inside withoutSmartRouting keeps this non-fatal.
	if s.config.ServerName == "" && len(s.config.Countries) == 0 {
		filtered = withoutSmartRouting(filtered)
	}

	// Sort servers: lowest score first (Proton API convention: lower = better for Quick Connect),
	// with lower load as tiebreaker.
	slices.SortFunc(filtered, func(a, b api.LogicalServer) int {
		if c := cmp.Compare(a.Score, b.Score); c != 0 {
			return c
		}
		return cmp.Compare(a.Load, b.Load)
	})

	if !s.config.AutoPing {
		return &filtered[0], 0, nil
	}

	// Represent every eligible location rather than letting the API's global
	// top ten hide entire regions. Two low-load choices per location provide a
	// fallback without probing thousands of near-identical logical servers.
	candidates := regionalCandidates(filtered)
	pings := ProbeCandidatesPing(candidates, len(candidates))
	return bestMeasuredCandidate(candidates, pings)

}

// SelectManualWithPing selects the explicitly requested server only after
// applying the same account/region filters used by automatic selection. It
// also validates the exact WireGuard peer and confirms that its endpoint
// answers the bounded ping probe. The method is intentionally separate from
// SelectBestWithPing so the automatic no-server branch keeps its existing
// ranking and fallback behavior.
func (s *ServerSelector) SelectManualWithPing(servers []api.LogicalServer) (*api.LogicalServer, int, error) {
	if s == nil || s.config == nil || strings.TrimSpace(s.config.ServerName) == "" {
		return nil, 0, fmt.Errorf("manual server selection requires -server")
	}

	requestedName := s.config.ServerName
	for i := range servers {
		candidate := &servers[i]
		if candidate.Name != requestedName || !isEligible(s.config, candidate) || slices.Contains(s.config.ExcludedServers, candidate.Name) {
			continue
		}

		peer := GetBestWireGuardPhysicalServer(candidate)
		if peer == nil {
			return nil, 0, fmt.Errorf("server %q has no usable WireGuard peer", candidate.Name)
		}

		probe := s.manualPing
		if probe == nil {
			probe = ProbePing
		}
		pingMs := probe(peer.EntryIP, 1200*time.Millisecond)
		if pingMs <= 0 || pingMs >= 999 {
			return nil, pingMs, fmt.Errorf("server %q did not respond to ping", candidate.Name)
		}

		return candidate, pingMs, nil
	}

	return nil, 0, fmt.Errorf("server %q is offline or outside current filters", requestedName)
}

// regionalCandidates considers every eligible server and retains the two
// lowest-load choices in each country/region/city. Input is not mutated.
func regionalCandidates(servers []api.LogicalServer) []api.LogicalServer {
	ordered := slices.Clone(servers)
	slices.SortFunc(ordered, func(a, b api.LogicalServer) int {
		if c := cmp.Compare(a.Load, b.Load); c != 0 {
			return c
		}
		if c := cmp.Compare(a.Score, b.Score); c != 0 {
			return c
		}
		return cmp.Compare(a.Name, b.Name)
	})
	type location struct{ country, region, city string }
	counts := make(map[location]int)
	var first, second []api.LogicalServer
	for _, srv := range ordered {
		phys := getPhysicalServerWithEndpoint(&srv)
		if phys == nil || phys.EntryIP == "" {
			continue
		}
		key := location{strings.ToUpper(srv.ExitCountry), strings.ToLower(strings.TrimSpace(srv.Region)), strings.ToLower(strings.TrimSpace(srv.City))}
		switch counts[key] {
		case 0:
			first = append(first, srv)
		case 1:
			second = append(second, srv)
		}
		counts[key]++
	}
	// First cover all locations, then their alternate candidates.
	return append(first, second...)
}

// Lower load is an estimate of available capacity, NOT measured bandwidth.
// Normalize both signals so 70% capacity / 30% latency has a stable meaning.
// API Score breaks ties only; its undocumented scale must not dominate RTT.
// Latency decides. Load only matters once a server is congested: below 60 % it is free,
// from 60 % to 100 % it inflates the measured RTT by up to 2x. A full server never hides a
// much faster one, and two similar RTTs still prefer the emptier server.
func routeCost(load, ping int) float64 {
	l := math.Max(0, math.Min(100, float64(load)))
	congestion := math.Max(0, l-60) / 40 // 0 at <=60 %, 1 at 100 %
	return float64(ping) * (1 + congestion)
}

func bestMeasuredCandidate(candidates []api.LogicalServer, pings map[string]int) (*api.LogicalServer, int, error) {
	consider := func(skipFull bool) (*api.LogicalServer, int) {
		var best *api.LogicalServer
		bestPing := 0
		bestCost := math.Inf(1)
		for i := range candidates {
			srv := &candidates[i]
			// A near-full server degrades voice regardless of RTT, so it is only a last resort.
			if skipFull && srv.Load >= 95 {
				continue
			}
			ping := pings[srv.Name]
			if ping <= 0 || ping >= 999 {
				continue
			}
			cost := routeCost(srv.Load, ping)
			if best == nil || cost < bestCost || (cost == bestCost && (ping < bestPing || (ping == bestPing && (srv.Score < best.Score || (srv.Score == best.Score && srv.Name < best.Name))))) {
				best, bestPing, bestCost = srv, ping, cost
			}
		}
		return best, bestPing
	}
	best, bestPing := consider(true)
	if best == nil {
		best, bestPing = consider(false)
	}
	if best == nil {
		return nil, 0, errors.New("nenhum servidor respondeu ao teste de latência; tente novamente ou escolha outra região")
	}
	return best, bestPing, nil
}

// SpeedCandidates uses the global regional scan as a shortlist, not as a
// substitute for throughput. The ping probe narrows it to the fastest routes
// before any bandwidth test is opened.
func (s *ServerSelector) SpeedCandidates(servers []api.LogicalServer, limit int) ([]api.LogicalServer, error) {
	candidates, _, err := s.SpeedCandidatesWithProgress(servers, limit, nil)
	return candidates, err
}

// SpeedCandidatesWithProgress runs the first two stages of the speed
// selection pipeline: it pings every normalized regional route, then returns
// the requested number of lowest-latency finalists. The returned map contains
// the measured ping for every route that was probed, allowing callers to show
// the ranking without measuring the same endpoint a second time.
func (s *ServerSelector) SpeedCandidatesWithProgress(servers []api.LogicalServer, limit int, progress PingProgressFunc) ([]api.LogicalServer, map[string]int, error) {
	eligible := EligibleServers(s.config, servers)
	// Same rule as SelectBestWithPing: automatic selection prefers a host that
	// is really where its country label says it is.
	if s.config.ServerName == "" && len(s.config.Countries) == 0 {
		eligible = withoutSmartRouting(eligible)
	}
	regional := regionalCandidates(eligible)
	candidates := make([]api.LogicalServer, 0, len(regional))
	for _, candidate := range regional {
		peer := GetBestWireGuardPhysicalServer(&candidate)
		if peer == nil {
			continue
		}
		// Keep the peer that passed validation first. ProbeCandidatesPing and
		// the speed test then inspect the same endpoint even if the API listed
		// an incomplete online peer before it.
		normalized := candidate
		normalized.Servers = append([]api.PhysicalServer{*peer}, candidate.Servers...)
		candidates = append(candidates, normalized)
	}
	pings := ProbeCandidatesPingWithProgress(candidates, len(candidates), progress)
	finalists, err := speedFinalistsWithPreference(candidates, pings, limit, s.prefersNearbyBrazil())
	return finalists, pings, err
}

// SpeedCandidatesWithProgressExcluding performs the same ping-only regional
// ranking but removes routes already in use/quarantine before returning the
// requested pool entries. The full regional list is ranked first so an
// excluded best route does not accidentally leave the pool undersized.
func (s *ServerSelector) SpeedCandidatesWithProgressExcluding(servers []api.LogicalServer, limit int, excluded map[string]struct{}, progress PingProgressFunc) ([]api.LogicalServer, map[string]int, error) {
	all, pings, err := s.SpeedCandidatesWithProgress(servers, len(servers), progress)
	if err != nil {
		return nil, pings, err
	}
	filtered := make([]api.LogicalServer, 0, min(limit, len(all)))
	for _, candidate := range all {
		if _, skip := excluded[candidate.Name]; skip {
			continue
		}
		filtered = append(filtered, candidate)
		if len(filtered) >= limit {
			break
		}
	}
	if len(filtered) == 0 {
		return nil, pings, errors.New("nenhum servidor elegível restante para a reserva de rota")
	}
	return filtered, pings, nil
}

func speedFinalists(candidates []api.LogicalServer, pings map[string]int, limit int) ([]api.LogicalServer, error) {
	return speedFinalistsWithPreference(candidates, pings, limit, false)
}

// Premium automatic selection still ranks by measured RTT, but a route in
// South America wins when its ping is within this small window of a farther
// route. This keeps the route geographically close to Brazil without allowing
// a clearly lower-latency server to lose just because of its country.
const nearbyBrazilPingWindowMs = 12

var nearbyBrazilCountries = map[string]struct{}{
	"AR": {}, // Argentina
	"BO": {}, // Bolivia
	"CL": {}, // Chile
	"CO": {}, // Colombia
	"EC": {}, // Ecuador
	"GY": {}, // Guyana
	"PE": {}, // Peru
	"PY": {}, // Paraguay
	"SR": {}, // Suriname
	"UY": {}, // Uruguay
	"VE": {}, // Venezuela
}

func (s *ServerSelector) prefersNearbyBrazil() bool {
	return s != nil && s.config != nil &&
		!s.config.FreeOnly && !s.config.SecureCoreOnly && len(s.config.Countries) == 0
}

func isNearbyBrazilCountry(country string) bool {
	_, ok := nearbyBrazilCountries[strings.ToUpper(strings.TrimSpace(country))]
	return ok
}

func speedFinalistsWithPreference(candidates []api.LogicalServer, pings map[string]int, limit int, preferNearby bool) ([]api.LogicalServer, error) {
	candidates = slices.Clone(candidates)
	maxPing := int(^uint(0) >> 1)
	minimumPing := maxPing
	if preferNearby {
		for _, candidate := range candidates {
			ping := pingRank(pings[candidate.Name])
			if ping < minimumPing {
				minimumPing = ping
			}
		}
	}
	slices.SortFunc(candidates, func(a, b api.LogicalServer) int {
		// The first stage is driven by measured latency. For Premium automatic
		// selection, nearby routes within the small window from the best measured
		// RTT are promoted as a group; this keeps the ordering transitive while
		// preserving a clearly lower-latency route anywhere else.
		pa, pb := pingRank(pings[a.Name]), pingRank(pings[b.Name])
		nearbyA := preferNearby && minimumPing < maxPing && pa <= minimumPing+nearbyBrazilPingWindowMs && isNearbyBrazilCountry(a.ExitCountry)
		nearbyB := preferNearby && minimumPing < maxPing && pb <= minimumPing+nearbyBrazilPingWindowMs && isNearbyBrazilCountry(b.ExitCountry)
		if nearbyA != nearbyB {
			if nearbyA {
				return -1
			}
			return 1
		}
		if c := cmp.Compare(pa, pb); c != 0 {
			return c
		}
		// Keep deterministic ordering for equal/unknown probes while retaining
		// useful fallbacks when ICMP/TCP probing is blocked.
		if c := cmp.Compare(a.Load, b.Load); c != 0 {
			return c
		}
		if c := cmp.Compare(a.Score, b.Score); c != 0 {
			return c
		}
		return cmp.Compare(a.Name, b.Name)
	})
	if len(candidates) == 0 {
		return nil, errors.New("nenhum candidato elegível na busca regional")
	}
	// Unknown probes sort after every measured RTT and remain only as
	// fallbacks. The tunnel preflight removes them when the endpoint itself is
	// unavailable, while still allowing a healthy route behind an ICMP block.
	return candidates[:min(max(0, limit), len(candidates))], nil
}

func pingRank(ping int) int {
	if ping <= 0 || ping >= 999 {
		return int(^uint(0) >> 1)
	}
	return ping
}

// CountryUnavailableError reports an ordinary selection filtered down to zero
// eligible servers. The typed error lets the JSON contract carry a stable code
// instead of relying on the caller to match this English wording.
type CountryUnavailableError struct {
	Countries []string
	Suffix    string
}

func (e *CountryUnavailableError) Error() string {
	return fmt.Sprintf("no suitable servers found for countries: %v%s", e.Countries, e.Suffix)
}

func (s *ServerSelector) buildNoServersError() error {
	suffix := ""
	if s.config.SecureCoreOnly {
		suffix = " with Secure Core"
	} else if s.config.P2PServersOnly {
		suffix = " with P2P support"
	}
	return &CountryUnavailableError{Countries: s.config.Countries, Suffix: suffix}
}

// GetBestPhysicalServer returns the first online physical server, or nil if the
// logical server has none. Returning an offline server would produce a config
// pointing at a dead endpoint.
func GetBestPhysicalServer(server *api.LogicalServer) *api.PhysicalServer {
	if server == nil {
		return nil
	}
	for i := range server.Servers {
		if server.Servers[i].Status == constants.StatusOnline {
			return &server.Servers[i]
		}
	}
	return nil
}

// GetBestWireGuardPhysicalServer returns the first online peer that can be
// consumed by the userspace WireGuard measurement and by the generated
// profile. API entries can briefly remain online while their endpoint or key
// is incomplete; letting those entries reach the transfer only creates a
// predictable failure after the expensive setup.
func GetBestWireGuardPhysicalServer(server *api.LogicalServer) *api.PhysicalServer {
	if server == nil {
		return nil
	}
	for i := range server.Servers {
		if usableWireGuardPhysicalServer(&server.Servers[i]) {
			return &server.Servers[i]
		}
	}
	return nil
}

func usableWireGuardPhysicalServer(peer *api.PhysicalServer) bool {
	if peer == nil || peer.Status != constants.StatusOnline || strings.TrimSpace(peer.ServicesDownReason) != "" {
		return false
	}
	if _, err := netip.ParseAddr(strings.TrimSpace(peer.EntryIP)); err != nil {
		return false
	}
	key, err := base64.StdEncoding.DecodeString(strings.TrimSpace(peer.X25519PublicKey))
	return err == nil && len(key) == 32
}

func getPhysicalServerWithEndpoint(server *api.LogicalServer) *api.PhysicalServer {
	if server == nil {
		return nil
	}
	for i := range server.Servers {
		peer := &server.Servers[i]
		if peer.Status == constants.StatusOnline && strings.TrimSpace(peer.EntryIP) != "" {
			return peer
		}
	}
	return nil
}

// printDebugServerList prints a debug list of filtered servers
func (s *ServerSelector) printDebugServerList(servers []api.LogicalServer) {
	fmt.Printf("\nDEBUG: Found %d servers after filtering:\n", len(servers))
	fmt.Println("==================================================================================")
	fmt.Printf("%-15s | %-18s | %-12s | Load | Score | Features\n", "Server", "City", "Tier")
	fmt.Println("----------------------------------------------------------------------------------")

	for i := range servers {
		features := api.GetFeatureNames(servers[i].Features)
		featureStr := "-"
		if len(features) > 0 {
			featureStr = strings.Join(features, ", ")
		}

		fmt.Printf("%-15s | %-18s | %-12s | %3d%% | %.2f | %s\n",
			servers[i].Name,
			servers[i].City,
			api.GetTierName(servers[i].Tier),
			servers[i].Load,
			servers[i].Score,
			featureStr)
	}

	fmt.Println("==================================================================================")
}
