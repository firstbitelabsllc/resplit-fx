package fx

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"
)

// Source fetches one provider's EUR-base rate snapshot.
//
// Each implementation owns exactly one upstream provider and an injected
// *http.Client so tests can supply a stub transport (or a fake Source entirely)
// without touching the network. The returned SourceSnapshot is normalized to the
// package-wide EUR-base, units-per-EUR convention (see crossrate.go).
type Source interface {
	// Fetch returns the latest EUR-base snapshot from this provider. It must
	// honor ctx cancellation/deadline and must NOT return a partially-zeroed
	// snapshot: an error is preferable to silently voting with bad data, since
	// Reconcile drops non-positive rates per-currency anyway.
	Fetch(ctx context.Context) (SourceSnapshot, error)
}

// HTTPDoer is the minimal slice of *http.Client the sources depend on. Accepting
// the interface (rather than *http.Client) is what makes the sources testable
// with a fake round-tripper or a fake doer.
type HTTPDoer interface {
	Do(req *http.Request) (*http.Response, error)
}

// maxRatePayloadBytes caps how much of a provider response we read. The rate
// tables are a few KiB; this guards against a hostile/buggy upstream streaming
// unbounded bytes into memory inside a Cloud Run Job.
const (
	maxRatePayloadBytes = 1 << 20 // 1 MiB
	defaultHTTPTimeout  = 15 * time.Second
)

// defaultHTTPClient bounds outbound provider requests when callers pass nil,
// avoiding http.DefaultClient's unbounded zero timeout.
var defaultHTTPClient = &http.Client{Timeout: defaultHTTPTimeout}

// --- open.er-api.com (Exchange Rate API) --------------------------------------

// erAPIDefaultURL is the EUR-base latest endpoint for open.er-api.com. The path
// already pins the base currency, so the response "rates" are units-per-EUR.
const erAPIDefaultURL = "https://open.er-api.com/v6/latest/EUR"

// ERAPISource fetches EUR-base rates from open.er-api.com/v6/latest/EUR.
type ERAPISource struct {
	Client HTTPDoer
	URL    string // overridable for tests; defaults to erAPIDefaultURL.
}

// NewERAPISource builds an open.er-api.com source over the given doer. A nil
// doer falls back to a timeout-bounded HTTP client.
func NewERAPISource(client HTTPDoer) *ERAPISource {
	if client == nil {
		client = defaultHTTPClient
	}
	return &ERAPISource{Client: client, URL: erAPIDefaultURL}
}

// erAPIResponse is the subset of the open.er-api.com payload we consume.
type erAPIResponse struct {
	Result            string             `json:"result"`
	TimeLastUpdateUTC string             `json:"time_last_update_utc"`
	BaseCode          string             `json:"base_code"`
	Rates             map[string]float64 `json:"rates"`
}

// Fetch implements Source.
func (s *ERAPISource) Fetch(ctx context.Context) (SourceSnapshot, error) {
	url := s.URL
	if url == "" {
		url = erAPIDefaultURL
	}
	body, err := getJSON(ctx, s.Client, url)
	if err != nil {
		return SourceSnapshot{}, fmt.Errorf("er-api: %w", err)
	}

	var raw erAPIResponse
	if err := json.Unmarshal(body, &raw); err != nil {
		return SourceSnapshot{}, fmt.Errorf("er-api: decode: %w", err)
	}
	if raw.Result != "" && raw.Result != "success" {
		return SourceSnapshot{}, fmt.Errorf("er-api: upstream result %q", raw.Result)
	}
	if base := strings.ToUpper(raw.BaseCode); base != "" && base != "EUR" {
		return SourceSnapshot{}, fmt.Errorf("er-api: unexpected base %q, want EUR", base)
	}
	if len(raw.Rates) == 0 {
		return SourceSnapshot{}, fmt.Errorf("er-api: empty rate table")
	}

	return SourceSnapshot{
		Source: "er-api",
		Date:   normalizeERAPIDate(raw.TimeLastUpdateUTC),
		Rates:  upperKeys(raw.Rates),
	}, nil
}

// --- frankfurter.dev v2 (blended rates only) ----------------------------------

// FrankfurterSourceID is the canonical source identifier written to published
// snapshots and manifests.
const FrankfurterSourceID = "frankfurter-v2"

// AppPickerCurrencies lists all 47 currencies in the Resplit app picker
// (including EUR = 1.0). Every published daily table must cover all 47.
var AppPickerCurrencies = []string{
	"AED", "ARS", "AUD", "BDT", "BHD", "BRL", "CAD", "CHF", "CLP", "CNY",
	"COP", "CZK", "DKK", "EGP", "EUR", "GBP", "HKD", "HUF", "IDR", "ILS",
	"INR", "ISK", "JPY", "KRW", "KWD", "LKR", "MAD", "MXN", "MYR", "NOK",
	"NZD", "OMR", "PEN", "PHP", "PKR", "PLN", "QAR", "RON", "SAR", "SEK",
	"SGD", "THB", "TRY", "TWD", "USD", "VND", "ZAR",
}

// frankfurterDefaultURL is the Frankfurter v2 blended EUR-base endpoint for
// the 46 non-EUR app picker currencies. It never requests `expand=providers`.
const frankfurterDefaultURL = "https://api.frankfurter.dev/v2/rates?base=EUR&quotes=AED,ARS,AUD,BDT,BHD,BRL,CAD,CHF,CLP,CNY,COP,CZK,DKK,EGP,GBP,HKD,HUF,IDR,ILS,INR,ISK,JPY,KRW,KWD,LKR,MAD,MXN,MYR,NOK,NZD,OMR,PEN,PHP,PKR,PLN,QAR,RON,SAR,SEK,SGD,THB,TRY,TWD,USD,VND,ZAR"

// FrankfurterSource fetches EUR-base blended rates from Frankfurter v2.
// Per-bank provider breakdowns (`expand=providers`) are strictly forbidden.
type FrankfurterSource struct {
	Client HTTPDoer
	URL    string // overridable for tests; defaults to frankfurterDefaultURL.
}

// NewFrankfurterSource builds a Frankfurter v2 blended source over the given doer.
func NewFrankfurterSource(client HTTPDoer) *FrankfurterSource {
	if client == nil {
		client = defaultHTTPClient
	}
	return &FrankfurterSource{Client: client, URL: frankfurterDefaultURL}
}

// assertFrankfurterBlendedURL rejects any URL requesting per-provider rates
// (`expand=...` or `/providers`).
func assertFrankfurterBlendedURL(rawURL string) error {
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return fmt.Errorf("frankfurter-v2: invalid URL %q: %w", rawURL, err)
	}
	for k := range parsed.Query() {
		if strings.EqualFold(k, "expand") {
			return fmt.Errorf("frankfurter-v2: expand parameter is forbidden; only blended rates may be published")
		}
	}
	if strings.Contains(strings.ToLower(parsed.Path), "/providers") {
		return fmt.Errorf("frankfurter-v2: provider endpoint is forbidden; only blended rates may be published")
	}
	return nil
}

// frankfurterV2Row is one blended quote entry from GET /v2/rates?base=EUR.
type frankfurterV2Row struct {
	Date  string  `json:"date"`
	Base  string  `json:"base"`
	Quote string  `json:"quote"`
	Rate  float64 `json:"rate"`
}

// Fetch implements Source for Frankfurter v2 blended rates.
func (s *FrankfurterSource) Fetch(ctx context.Context) (SourceSnapshot, error) {
	reqURL := s.URL
	if reqURL == "" {
		reqURL = frankfurterDefaultURL
	}
	if err := assertFrankfurterBlendedURL(reqURL); err != nil {
		return SourceSnapshot{}, err
	}
	body, err := getJSON(ctx, s.Client, reqURL)
	if err != nil {
		return SourceSnapshot{}, fmt.Errorf("frankfurter-v2: %w", err)
	}

	var rawRows []map[string]json.RawMessage
	if err := json.Unmarshal(body, &rawRows); err != nil {
		return SourceSnapshot{}, fmt.Errorf("frankfurter-v2: decode array: %w", err)
	}
	if len(rawRows) == 0 {
		return SourceSnapshot{}, fmt.Errorf("frankfurter-v2: empty rate table")
	}

	rates := make(map[string]float64, len(rawRows)+1)
	var minDate, maxDate string
	for _, rawObj := range rawRows {
		if _, hasProviders := rawObj["providers"]; hasProviders {
			return SourceSnapshot{}, fmt.Errorf("frankfurter-v2: per-provider rate data is forbidden; only blended rates may be published")
		}
		if _, hasProvider := rawObj["provider"]; hasProvider {
			return SourceSnapshot{}, fmt.Errorf("frankfurter-v2: per-provider rate data is forbidden; only blended rates may be published")
		}
		reencoded, err := json.Marshal(rawObj)
		if err != nil {
			return SourceSnapshot{}, fmt.Errorf("frankfurter-v2: marshal row: %w", err)
		}
		var row frankfurterV2Row
		if err := json.Unmarshal(reencoded, &row); err != nil {
			return SourceSnapshot{}, fmt.Errorf("frankfurter-v2: decode row: %w", err)
		}
		if base := strings.ToUpper(strings.TrimSpace(row.Base)); base != "EUR" {
			return SourceSnapshot{}, fmt.Errorf("frankfurter-v2: unexpected base %q, want EUR", row.Base)
		}
		if _, err := time.Parse("2006-01-02", row.Date); err != nil {
			return SourceSnapshot{}, fmt.Errorf("frankfurter-v2: invalid row date %q", row.Date)
		}
		quote := strings.ToUpper(strings.TrimSpace(row.Quote))
		if len(quote) != 3 {
			return SourceSnapshot{}, fmt.Errorf("frankfurter-v2: invalid quote currency %q", row.Quote)
		}
		if _, dup := rates[quote]; dup {
			return SourceSnapshot{}, fmt.Errorf("frankfurter-v2: duplicate quote currency %q", quote)
		}
		if row.Rate <= 0 || math.IsNaN(row.Rate) || math.IsInf(row.Rate, 0) {
			return SourceSnapshot{}, fmt.Errorf("frankfurter-v2: invalid non-positive rate %g for %s", row.Rate, quote)
		}
		if quote == "EUR" {
			if math.Abs(row.Rate-1) > 1e-9 {
				return SourceSnapshot{}, fmt.Errorf("frankfurter-v2: EUR self-rate must equal 1, got %g", row.Rate)
			}
			rates["EUR"] = 1
			continue
		}
		rates[quote] = row.Rate
		if minDate == "" || row.Date < minDate {
			minDate = row.Date
		}
		if maxDate == "" || row.Date > maxDate {
			maxDate = row.Date
		}
	}

	if minDate == "" {
		return SourceSnapshot{}, fmt.Errorf("frankfurter-v2: empty non-base rate table")
	}
	if minDate != maxDate {
		return SourceSnapshot{}, fmt.Errorf("frankfurter-v2: mixed upstream dates %s..%s; refusing to relabel rates", minDate, maxDate)
	}

	rates["EUR"] = 1
	var missing []string
	for _, code := range AppPickerCurrencies {
		if _, ok := rates[code]; !ok {
			missing = append(missing, code)
		}
	}
	if len(missing) > 0 {
		sort.Strings(missing)
		return SourceSnapshot{}, fmt.Errorf("frankfurter-v2: missing required picker currencies: %s", strings.Join(missing, ", "))
	}

	return SourceSnapshot{
		Source: FrankfurterSourceID,
		Date:   minDate,
		Rates:  rates,
	}, nil
}

// --- shared HTTP plumbing -----------------------------------------------------

// getJSON performs a GET and returns the (bounded) response body, mapping
// non-2xx and transport failures to errors. It never returns a nil error with an
// empty body.
func getJSON(ctx context.Context, client HTTPDoer, url string) ([]byte, error) {
	if client == nil {
		client = defaultHTTPClient
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, fmt.Errorf("build request: %w", err)
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "resplit-fx-publish/1 (+https://resplit.app)")

	resp, err := client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("transport: %w", err)
	}
	defer func() { _ = resp.Body.Close() }()

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxRatePayloadBytes+1))
	if err != nil {
		return nil, fmt.Errorf("read body: %w", err)
	}
	if len(body) > maxRatePayloadBytes {
		return nil, fmt.Errorf("response body exceeds %d byte limit", maxRatePayloadBytes)
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("status %d", resp.StatusCode)
	}
	if len(body) == 0 {
		return nil, fmt.Errorf("empty response body")
	}
	return body, nil
}

// upperKeys returns a copy of m with all keys upper-cased, so currency codes are
// compared on a single canonical case across providers.
func upperKeys(m map[string]float64) map[string]float64 {
	out := make(map[string]float64, len(m))
	for k, v := range m {
		out[strings.ToUpper(k)] = v
	}
	return out
}

// normalizeERAPIDate maps open.er-api.com's RFC1123-ish time_last_update_utc
// (e.g. "Fri, 30 May 2026 00:00:01 +0000") to an ISO-8601 date when possible,
// falling back to the raw string so we never drop provenance.
func normalizeERAPIDate(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	for _, layout := range []string{
		"Mon, 02 Jan 2006 15:04:05 -0700",
		"Mon, 2 Jan 2006 15:04:05 -0700",
		"Mon, 02 Jan 2006 15:04:05 MST",
	} {
		if t, err := time.Parse(layout, raw); err == nil {
			return t.UTC().Format("2006-01-02")
		}
	}
	return raw
}
