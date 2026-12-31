package fx

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sort"
	"strings"
	"time"
)

// ObjectWriter abstracts the artifact sink (in prod: a GCS bucket). It exists so
// PublishLatest can be unit-tested with a fake writer instead of hitting real
// GCS. The production implementation lives in cmd/fx-publish (newGCSWriter)
// and wraps cloud.google.com/go/storage.
type ObjectWriter interface {
	// WriteObject uploads body to objectPath with the given contentType and
	// cacheControl header. It must overwrite any existing object atomically from
	// the reader's perspective (GCS object writes are atomic on Close).
	WriteObject(ctx context.Context, objectPath string, body []byte, contentType, cacheControl string) error
}

// Publish-path tuning knobs.
const (
	// ObjectContentType is the MIME type stamped on every precomputed object.
	ObjectContentType = "application/json; charset=utf-8"

	// ObjectCacheControl is the Cache-Control header for the precomputed objects
	// behind Cloud CDN. 5-minute edge cache + SWR keeps the read path warm while
	// the next publish cycle (Cloud Scheduler) refreshes the origin.
	ObjectCacheControl = "public, max-age=300, stale-while-revalidate=86400"

	// DefaultMaxRateAge is how stale a source snapshot's Date may be before the
	// freshness gate refuses to publish. ECB publishes on business days, so we
	// allow a weekend-plus-holiday cushion.
	DefaultMaxRateAge = 96 * time.Hour

	// MetaObjectPath is the completion manifest written strictly last after every
	// per-currency artifact under latest/ has been uploaded.
	MetaObjectPath = "meta.json"

	// CompactLatestObjectPath is the single EUR-base latest snapshot (~4 KB)
	// used by the off-the-fork compact architecture.
	CompactLatestObjectPath = "latest.json"

	// CompactSchemaVersion identifies the compact EUR-base daily snapshot format.
	CompactSchemaVersion = 2
)

// CompactSnapshot is the single ~4 KB EUR-base daily snapshot written to
// snapshots/<date>.json and latest.json in the off-the-fork compact layout.
// Edge readers compute any from->to pair via CrossRate(Rates, from, to) with
// 0-ULP IEEE-754 parity against PrecomputeObjects.
type CompactSnapshot struct {
	SchemaVersion   int                `json:"schemaVersion"`
	Date            string             `json:"date"`
	Base            string             `json:"base"`
	Rates           map[string]float64 `json:"rates"`
	SHA256          string             `json:"sha256"`
	GeneratedAt     string             `json:"generatedAt,omitempty"`
	PublishedSource string             `json:"publishedSource,omitempty"`
	UpstreamDate    string             `json:"upstreamDate,omitempty"`
	Sources         []string           `json:"sources,omitempty"`
}

// CompactSnapshotPath returns the immutable daily snapshot key for a date.
func CompactSnapshotPath(date string) string {
	return "snapshots/" + date + ".json"
}

// CompactRatesSHA256 computes a deterministic lowercase-hex SHA-256 over the
// sorted lowercase EUR-base rate payload `{base,date,rates}`, matching the
// Worker's `computeSnapshotSha256` digest format.
func CompactRatesSHA256(date string, rates map[string]float64) (string, error) {
	lower := make(map[string]float64, len(rates)+1)
	for code, rate := range rates {
		lower[toLowerASCII(code)] = rate
	}
	if _, ok := lower["eur"]; !ok {
		lower["eur"] = 1
	}
	payload := struct {
		Base  string             `json:"base"`
		Date  string             `json:"date"`
		Rates map[string]float64 `json:"rates"`
	}{
		Base:  "eur",
		Date:  date,
		Rates: lower,
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:]), nil
}

// PublishCompact reconciles rates with the same 2-of-N quorum, freshness, and
// coverage gates as PublishLatest, then writes ONLY 3 compact objects instead
// of N per-currency cross-pair matrices:
//  1. snapshots/<date>.json (~4 KB, immutable EUR-base snapshot + SHA-256)
//  2. latest.json           (~4 KB, latest EUR-base snapshot + SHA-256)
//  3. meta.json             (completion manifest written strictly last)
func PublishCompact(ctx context.Context, sources []Source, w ObjectWriter, cfg PublishConfig) (PublishResult, error) {
	if cfg.MinAgree < 1 {
		return PublishResult{}, fmt.Errorf("fx: MinAgree must be >= 1, got %d", cfg.MinAgree)
	}
	if w == nil {
		return PublishResult{}, errors.New("fx: nil object writer")
	}

	snaps := fetchAll(ctx, sources)
	if err := checkForbiddenSources(snaps, cfg.ForbidSources); err != nil {
		return PublishResult{}, err
	}
	fetched := snapshotSources(snaps)
	fresh := freshSnapshots(snaps, cfg.now(), cfg.maxRateAge(), cfg.allowUndatedSet())
	freshSources := snapshotSources(fresh)

	if len(snaps) > 0 && len(fresh) == 0 {
		return PublishResult{}, fmt.Errorf("%w: all %d snapshots older than %s or missing valid date (fetched: %s)",
			ErrStaleGate, len(snaps), cfg.maxRateAge(), strings.Join(fetched, ","))
	}
	if len(fresh) < cfg.MinAgree {
		return PublishResult{Sources: freshSources}, fmt.Errorf("%w: %d fresh usable sources (of %d fetched), need %d",
			ErrCoverageGate, len(fresh), len(snaps), cfg.MinAgree)
	}

	rates, failed, err := Reconcile(fresh, cfg.MinAgree)
	if err != nil {
		return PublishResult{Sources: freshSources}, fmt.Errorf("fx: reconcile: %w", err)
	}
	if len(rates) == 0 {
		return PublishResult{Sources: freshSources}, ErrEmptyReconcile
	}
	if err := validatePublishedRates(rates, cfg); err != nil {
		return PublishResult{Sources: freshSources}, err
	}

	date := reconciledDate(fresh)
	generatedAt := cfg.now().UTC().Format(time.RFC3339)

	lowerRates := make(map[string]float64, len(rates)+1)
	currencies := make([]string, 0, len(rates)+1)
	for code, rate := range rates {
		lowerRates[toLowerASCII(code)] = rate
	}
	if _, ok := lowerRates["eur"]; !ok {
		lowerRates["eur"] = 1
	}
	for code := range lowerRates {
		currencies = append(currencies, strings.ToUpper(code))
	}
	sort.Strings(currencies)

	digest, err := CompactRatesSHA256(date, lowerRates)
	if err != nil {
		return PublishResult{Sources: freshSources}, fmt.Errorf("fx: digest: %w", err)
	}

	publishedSource := ""
	if len(freshSources) == 1 {
		publishedSource = freshSources[0]
	}

	snapshotBody, err := json.Marshal(CompactSnapshot{
		SchemaVersion:   CompactSchemaVersion,
		Date:            date,
		Base:            "eur",
		Rates:           lowerRates,
		SHA256:          digest,
		PublishedSource: publishedSource,
		UpstreamDate:    date,
		Sources:         freshSources,
	})
	if err != nil {
		return PublishResult{Sources: freshSources}, fmt.Errorf("fx: marshal snapshot: %w", err)
	}

	latestBody, err := json.Marshal(CompactSnapshot{
		SchemaVersion:   CompactSchemaVersion,
		Date:            date,
		Base:            "eur",
		Rates:           lowerRates,
		SHA256:          digest,
		GeneratedAt:     generatedAt,
		PublishedSource: publishedSource,
		UpstreamDate:    date,
		Sources:         freshSources,
	})
	if err != nil {
		return PublishResult{Sources: freshSources}, fmt.Errorf("fx: marshal latest: %w", err)
	}

	manifestBody, err := json.Marshal(PublishManifest{
		Base:          "EUR",
		Date:          date,
		GeneratedAt:   generatedAt,
		Sources:       freshSources,
		Currencies:    currencies,
		CurrencyCount: len(currencies),
		FailedQuorum:  failed,
	})
	if err != nil {
		return PublishResult{Sources: freshSources}, fmt.Errorf("fx: marshal %s: %w", MetaObjectPath, err)
	}

	plan := []encodedArtifact{
		{path: CompactSnapshotPath(date), body: snapshotBody},
		{path: CompactLatestObjectPath, body: latestBody},
		{path: MetaObjectPath, body: manifestBody},
	}

	written := make([]string, 0, len(plan))
	for i, item := range plan {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return PublishResult{Sources: freshSources}, newPartialPublishError(written, item.path, plan[i+1:], ctxErr)
		}
		if writeErr := w.WriteObject(ctx, item.path, item.body, ObjectContentType, ObjectCacheControl); writeErr != nil {
			return PublishResult{Sources: freshSources}, newPartialPublishError(written, item.path, plan[i+1:], writeErr)
		}
		written = append(written, item.path)
	}

	return PublishResult{
		Base:          "EUR",
		Date:          date,
		Sources:       freshSources,
		CurrencyCount: len(currencies),
		FailedQuorum:  failed,
	}, nil
}

// ErrCoverageGate is returned when fewer than minAgree sources passed quorum, so
// the 2-of-N quorum that fixes the May-2026 SPOF cannot be satisfied.
var ErrCoverageGate = errors.New("fx: coverage gate failed")

// ErrStaleGate is returned when every usable source snapshot is older than the
// configured freshness window, so we refuse to republish stale rates.
var ErrStaleGate = errors.New("fx: freshness gate failed")

// ErrEmptyReconcile is returned when reconciliation produced no rates at all
// (nothing passed quorum), which would yield an empty/garbage artifact set.
var ErrEmptyReconcile = errors.New("fx: reconciliation produced no rates")

// ErrForbiddenSource is returned when a non-publishable source (such as er-api)
// is passed to a publisher configured to forbid it.
var ErrForbiddenSource = errors.New("fx: forbidden publish source")

// ErrMissingPickerCurrency is returned when RequirePickerCurrencies is enabled
// and one or more of the 47 app picker currencies are absent.
var ErrMissingPickerCurrency = errors.New("fx: missing required picker currency")

// ErrAbsurdJump is returned when a rate moves more than MaxRateJumpRatio vs
// PriorRates.
var ErrAbsurdJump = errors.New("fx: absurd rate jump")

// DefaultMaxRateJumpRatio is the maximum allowed single-day ratio move vs prior.
const DefaultMaxRateJumpRatio = 2.0

// PartialPublishError is returned by PublishLatest when artifact upload fails
// or is cancelled during the write phase. Because GCS has no cross-object
// transaction, callers can inspect WrittenPaths, FailedPath, and RemainingPaths
// (and IsPartial) to alert accurately when a live publish stops mid-flight
// before writing meta.json.
type PartialPublishError struct {
	WrittenPaths   []string
	FailedPath     string
	RemainingPaths []string
	Err            error
}

func (e *PartialPublishError) Error() string {
	return fmt.Sprintf(
		"fx: publish failed on %s (%d written, %d remaining): %v",
		e.FailedPath, len(e.WrittenPaths), len(e.RemainingPaths), e.Err,
	)
}

// Unwrap exposes the underlying write or context error for errors.Is/As.
func (e *PartialPublishError) Unwrap() error { return e.Err }

// IsPartial reports whether at least one object was already uploaded before the
// failure, leaving the live prefix in a mixed state without an updated meta.json.
func (e *PartialPublishError) IsPartial() bool { return len(e.WrittenPaths) > 0 }

// PublishConfig parameterizes a publish run.
type PublishConfig struct {
	// MinAgree is the quorum threshold forwarded to Reconcile (2 = the 2-of-N
	// fix for the May-2026 single-source outage).
	MinAgree int

	// MaxRateAge bounds snapshot staleness. Zero defaults to DefaultMaxRateAge.
	MaxRateAge time.Duration

	// AllowUndatedSources explicitly permits named sources to pass the freshness
	// gate when their snapshot Date is blank or unparseable. Empty/nil fails
	// closed on every missing or unparseable snapshot date.
	AllowUndatedSources []string

	// RequirePickerCurrencies enforces that all 47 app picker currencies are
	// present with finite positive rates and EUR == 1.0 before writing anything.
	RequirePickerCurrencies bool

	// ForbidSources rejects publishing if any fetched snapshot comes from a
	// forbidden source id (for example "er-api").
	ForbidSources []string

	// PriorRates, when non-nil, enables single-day jump sanity checks against
	// the prior day's EUR-base rates (default max ratio 2.0x).
	PriorRates map[string]float64

	// MaxRateJumpRatio bounds the allowed ratio move vs PriorRates. Zero
	// defaults to DefaultMaxRateJumpRatio (2.0).
	MaxRateJumpRatio float64

	// Now is injected for deterministic tests. Nil defaults to time.Now.
	Now func() time.Time
}

func (c PublishConfig) allowUndatedSet() map[string]struct{} {
	if len(c.AllowUndatedSources) == 0 {
		return nil
	}
	allowed := make(map[string]struct{}, len(c.AllowUndatedSources))
	for _, src := range c.AllowUndatedSources {
		if src != "" {
			allowed[src] = struct{}{}
		}
	}
	return allowed
}

func (c PublishConfig) now() time.Time {
	if c.Now != nil {
		return c.Now()
	}
	return time.Now().UTC()
}

func (c PublishConfig) maxRateAge() time.Duration {
	if c.MaxRateAge > 0 {
		return c.MaxRateAge
	}
	return DefaultMaxRateAge
}

// CurrencyObject is the precomputed per-currency artifact shape written to
// /latest/<ccy>.min.json. It is EUR-base: Rates maps every other currency code
// to units-per-1-<Base>, derived from the reconciled EUR-base table via
// CrossRate so iOS can convert without a second lookup.
type CurrencyObject struct {
	Base        string             `json:"base"`         // this object's base currency (upper-case)
	Date        string             `json:"date"`         // reconciled snapshot date (ISO-8601)
	GeneratedAt string             `json:"generated_at"` // RFC3339 publish timestamp
	Sources     []string           `json:"sources"`      // provider ids that contributed to quorum
	Rates       map[string]float64 `json:"rates"`        // <Base>->code, units-per-1-Base
}

// PublishManifest is the completion manifest written strictly last to meta.json
// after every per-currency artifact under latest/ succeeds. Canaries and readers
// can verify meta.json against latest/*.min.json to detect partial publishes.
type PublishManifest struct {
	Base          string   `json:"base"`
	Date          string   `json:"date"`
	GeneratedAt   string   `json:"generated_at"`
	Sources       []string `json:"sources"`
	Currencies    []string `json:"currencies"`
	CurrencyCount int      `json:"currency_count"`
	FailedQuorum  []string `json:"failed_quorum,omitempty"`
}

// PublishResult summarizes a publish run for the caller's logs and telemetry.
//
// Sources names the upstreams that returned a usable snapshot, and is populated
// on the gate failures that abort the publish too: during a partial upstream
// outage the caller must still be able to tell a healthy provider from a failed
// one. The one exception is the freshness gate, which excludes every snapshot it
// rejects and so reports no available sources (their names go into the error
// instead). Every other field is only meaningful when the run succeeded.
type PublishResult struct {
	Base          string   // EUR — the reconciliation base
	Date          string   // reconciled snapshot date
	Sources       []string // sources that returned a usable snapshot
	CurrencyCount int      // number of per-currency objects written
	FailedQuorum  []string // currencies that appeared but missed quorum
}

// PublishLatest is the publish-path entrypoint shared by the Cloud Run Job.
//
// Pipeline:
//  1. Fetch every source concurrently (a single source error is tolerated as
//     long as the coverage gate still passes).
//  2. Run the freshness gate over the snapshots that fetched.
//  3. Reconcile via the 2-of-N quorum (Reconcile).
//  4. Apply the coverage gate (>= minAgree sources actually contributed).
//  5. Precompute and marshal every per-currency CurrencyObject plus the
//     completion manifest (meta.json) in memory before performing any upload.
//  6. Write each /latest/<ccy>.min.json sequentially in sorted order, then write
//     meta.json strictly last as the completion marker.
//
// Failure semantics:
//   - If any gate, precomputation, or JSON marshal step fails, zero objects are
//     written and prior live artifacts remain untouched.
//   - Because GCS does not provide multi-object transactions across separate
//     /latest/<ccy>.min.json paths, a mid-loop write error or context
//     cancellation can leave earlier currency objects updated while later ones
//     remain on the previous snapshot. PublishLatest stops immediately without
//     writing meta.json and returns *PartialPublishError with exact
//     WrittenPaths, FailedPath, and RemainingPaths so callers and canaries can
//     detect and alert on partial state.
func PublishLatest(ctx context.Context, sources []Source, w ObjectWriter, cfg PublishConfig) (PublishResult, error) {
	if cfg.MinAgree < 1 {
		return PublishResult{}, fmt.Errorf("fx: MinAgree must be >= 1, got %d", cfg.MinAgree)
	}
	if w == nil {
		return PublishResult{}, errors.New("fx: nil object writer")
	}

	snaps := fetchAll(ctx, sources)
	if err := checkForbiddenSources(snaps, cfg.ForbidSources); err != nil {
		return PublishResult{}, err
	}
	fetched := snapshotSources(snaps)
	fresh := freshSnapshots(snaps, cfg.now(), cfg.maxRateAge(), cfg.allowUndatedSet())
	freshSources := snapshotSources(fresh)

	// Freshness gate: drop stale snapshots and missing/unparseable dates (unless
	// explicitly allow-listed) before coverage or quorum reconciliation so stale
	// or undated payloads can neither satisfy MinAgree nor vote on rates.
	if len(snaps) > 0 && len(fresh) == 0 {
		return PublishResult{}, fmt.Errorf("%w: all %d snapshots older than %s or missing valid date (fetched: %s)",
			ErrStaleGate, len(snaps), cfg.maxRateAge(), strings.Join(fetched, ","))
	}

	// Coverage gate (pre-reconcile): require at least minAgree fresh snapshots
	// so quorum is backed strictly by current providers.
	if len(fresh) < cfg.MinAgree {
		return PublishResult{Sources: freshSources}, fmt.Errorf("%w: %d fresh usable sources (of %d fetched), need %d",
			ErrCoverageGate, len(fresh), len(snaps), cfg.MinAgree)
	}

	rates, failed, err := Reconcile(fresh, cfg.MinAgree)
	if err != nil {
		return PublishResult{Sources: freshSources}, fmt.Errorf("fx: reconcile: %w", err)
	}
	if len(rates) == 0 {
		return PublishResult{Sources: freshSources}, ErrEmptyReconcile
	}
	if err := validatePublishedRates(rates, cfg); err != nil {
		return PublishResult{Sources: freshSources}, err
	}

	date := reconciledDate(fresh)
	generatedAt := cfg.now().UTC().Format(time.RFC3339)

	objects, err := PrecomputeObjects(rates, freshSources, date, generatedAt)
	if err != nil {
		return PublishResult{Sources: freshSources}, fmt.Errorf("fx: precompute: %w", err)
	}

	plan := make([]encodedArtifact, 0, len(objects)+1)
	currencies := make([]string, 0, len(objects))
	for _, obj := range objects {
		body, marshalErr := json.Marshal(obj.payload)
		if marshalErr != nil {
			return PublishResult{Sources: freshSources}, fmt.Errorf("fx: marshal %s: %w", obj.path, marshalErr)
		}
		plan = append(plan, encodedArtifact{path: obj.path, body: body})
		currencies = append(currencies, obj.payload.Base)
	}
	manifestBody, marshalErr := json.Marshal(PublishManifest{
		Base:          "EUR",
		Date:          date,
		GeneratedAt:   generatedAt,
		Sources:       freshSources,
		Currencies:    currencies,
		CurrencyCount: len(objects),
		FailedQuorum:  failed,
	})
	if marshalErr != nil {
		return PublishResult{Sources: freshSources}, fmt.Errorf("fx: marshal %s: %w", MetaObjectPath, marshalErr)
	}
	plan = append(plan, encodedArtifact{path: MetaObjectPath, body: manifestBody})

	written := make([]string, 0, len(plan))
	for i, item := range plan {
		if ctxErr := ctx.Err(); ctxErr != nil {
			return PublishResult{Sources: freshSources}, newPartialPublishError(written, item.path, plan[i+1:], ctxErr)
		}
		if writeErr := w.WriteObject(ctx, item.path, item.body, ObjectContentType, ObjectCacheControl); writeErr != nil {
			return PublishResult{Sources: freshSources}, newPartialPublishError(written, item.path, plan[i+1:], writeErr)
		}
		written = append(written, item.path)
	}

	return PublishResult{
		Base:          "EUR",
		Date:          date,
		Sources:       freshSources,
		CurrencyCount: len(objects),
		FailedQuorum:  failed,
	}, nil
}

type encodedArtifact struct {
	path string
	body []byte
}

func newPartialPublishError(written []string, failedPath string, remaining []encodedArtifact, cause error) *PartialPublishError {
	var writtenCopy []string
	if len(written) > 0 {
		writtenCopy = append([]string(nil), written...)
	}
	var remainingPaths []string
	if len(remaining) > 0 {
		remainingPaths = make([]string, len(remaining))
		for i, item := range remaining {
			remainingPaths[i] = item.path
		}
	}
	return &PartialPublishError{
		WrittenPaths:   writtenCopy,
		FailedPath:     failedPath,
		RemainingPaths: remainingPaths,
		Err:            cause,
	}
}

// precomputed pairs an object path with its marshalable payload.
type precomputed struct {
	path    string
	payload CurrencyObject
}

// PrecomputeObjects builds one EUR-base CurrencyObject per currency present in
// the reconciled table. Each object's Rates are base->code derived via CrossRate
// so the read path needs no second division. Object path is /latest/<ccy>.min.json
// with a lower-case currency code.
func PrecomputeObjects(rates map[string]float64, sources []string, date, generatedAt string) ([]precomputed, error) {
	// EUR is implicitly 1.0 in the EUR-base table; make it explicit so it gets
	// its own object even when no source listed it.
	base := make(map[string]float64, len(rates)+1)
	for k, v := range rates {
		base[k] = v
	}
	if _, ok := base["EUR"]; !ok {
		base["EUR"] = 1
	}

	codes := make([]string, 0, len(base))
	for code := range base {
		codes = append(codes, code)
	}
	sort.Strings(codes) // deterministic object order for stable diffs/tests

	out := make([]precomputed, 0, len(codes))
	for _, from := range codes {
		objRates := make(map[string]float64, len(base))
		for _, to := range codes {
			rate, err := CrossRate(base, from, to)
			if err != nil {
				return nil, fmt.Errorf("crossrate %s->%s: %w", from, to, err)
			}
			objRates[to] = rate
		}
		out = append(out, precomputed{
			path: ObjectPath(from),
			payload: CurrencyObject{
				Base:        from,
				Date:        date,
				GeneratedAt: generatedAt,
				Sources:     sources,
				Rates:       objRates,
			},
		})
	}
	return out, nil
}

// ObjectPath returns the artifact object key for a currency code, e.g.
// "USD" -> "latest/usd.min.json". The code is lower-cased to match the read-path
// URL convention (/latest/<ccy>.min.json).
func ObjectPath(code string) string {
	return "latest/" + toLowerASCII(code) + ".min.json"
}

// --- internal helpers ---------------------------------------------------------

// fetchResult carries one source's outcome off the worker goroutines.
type fetchResult struct {
	snap SourceSnapshot
	err  error
}

// fetchAll fetches every source concurrently and returns the snapshots that
// succeeded. Per-source errors are dropped here on purpose: the coverage gate in
// PublishLatest is the single place that decides whether enough sources survived.
func fetchAll(ctx context.Context, sources []Source) []SourceSnapshot {
	if len(sources) == 0 {
		return nil
	}

	results := make(chan fetchResult, len(sources))
	for _, src := range sources {
		go func(s Source) {
			if s == nil {
				results <- fetchResult{err: errors.New("fx: nil source")}
				return
			}
			snap, err := s.Fetch(ctx)
			results <- fetchResult{snap: snap, err: err}
		}(src)
	}

	snaps := make([]SourceSnapshot, 0, len(sources))
	for range sources {
		r := <-results
		if r.err != nil || len(r.snap.Rates) == 0 {
			continue
		}
		snaps = append(snaps, r.snap)
	}
	return snaps
}

// freshSnapshots filters snaps down to those whose Date parses and is within
// maxAge of now. Missing or unparseable dates fail closed unless snap.Source
// appears in allowUndated.
func freshSnapshots(snaps []SourceSnapshot, now time.Time, maxAge time.Duration, allowUndated map[string]struct{}) []SourceSnapshot {
	var out []SourceSnapshot
	for _, snap := range snaps {
		if d, ok := parseSnapshotDate(snap.Date); ok {
			if now.Sub(d) <= maxAge {
				out = append(out, snap)
			}
			continue
		}
		if _, allowed := allowUndated[snap.Source]; allowed {
			out = append(out, snap)
		}
	}
	return out
}

// parseSnapshotDate parses a snapshot Date as an ISO-8601 date (or RFC3339),
// returning false when it can't be interpreted.
func parseSnapshotDate(s string) (time.Time, bool) {
	if s == "" {
		return time.Time{}, false
	}
	for _, layout := range []string{"2006-01-02", time.RFC3339} {
		if t, err := time.Parse(layout, s); err == nil {
			return t.UTC(), true
		}
	}
	return time.Time{}, false
}

// snapshotSources returns the sorted, de-duplicated list of contributing source
// ids for provenance stamping.
func snapshotSources(snaps []SourceSnapshot) []string {
	seen := make(map[string]struct{}, len(snaps))
	out := make([]string, 0, len(snaps))
	for _, snap := range snaps {
		if snap.Source == "" {
			continue
		}
		if _, ok := seen[snap.Source]; ok {
			continue
		}
		seen[snap.Source] = struct{}{}
		out = append(out, snap.Source)
	}
	sort.Strings(out)
	return out
}

// reconciledDate picks the most recent parseable snapshot date as the published
// date, falling back to the first non-empty raw date, then to "" .
func reconciledDate(snaps []SourceSnapshot) string {
	var best time.Time
	var bestRaw string
	var fallback string
	for _, snap := range snaps {
		if snap.Date == "" {
			continue
		}
		if fallback == "" {
			fallback = snap.Date
		}
		if d, ok := parseSnapshotDate(snap.Date); ok && d.After(best) {
			best = d
			bestRaw = snap.Date
		}
	}
	if bestRaw != "" {
		return bestRaw
	}
	return fallback
}

// toLowerASCII lower-cases an ASCII currency code without importing strings for
// this hot, single-purpose path. Currency codes are always ASCII letters.
func toLowerASCII(s string) string {
	b := []byte(s)
	for i := range b {
		if b[i] >= 'A' && b[i] <= 'Z' {
			b[i] += 'a' - 'A'
		}
	}
	return string(b)
}

func checkForbiddenSources(snaps []SourceSnapshot, forbidden []string) error {
	if len(forbidden) == 0 {
		return nil
	}
	deny := make(map[string]struct{}, len(forbidden))
	for _, s := range forbidden {
		deny[strings.ToLower(strings.TrimSpace(s))] = struct{}{}
	}
	for _, snap := range snaps {
		if _, blocked := deny[strings.ToLower(strings.TrimSpace(snap.Source))]; blocked {
			return fmt.Errorf("%w: %q cannot be published", ErrForbiddenSource, snap.Source)
		}
	}
	return nil
}

func validatePublishedRates(rates map[string]float64, cfg PublishConfig) error {
	if eur, ok := rates["EUR"]; ok {
		if math.IsNaN(eur) || math.IsInf(eur, 0) || math.Abs(eur-1) > 1e-9 {
			return fmt.Errorf("fx: EUR self-rate must equal 1, got %g", eur)
		}
	}
	if cfg.RequirePickerCurrencies {
		var missing []string
		for _, code := range AppPickerCurrencies {
			if code == "EUR" {
				continue
			}
			v, ok := rates[code]
			if !ok || v <= 0 || math.IsNaN(v) || math.IsInf(v, 0) {
				missing = append(missing, code)
			}
		}
		if len(missing) > 0 {
			sort.Strings(missing)
			return fmt.Errorf("%w: %s", ErrMissingPickerCurrency, strings.Join(missing, ", "))
		}
	}
	if len(cfg.PriorRates) > 0 {
		maxRatio := cfg.MaxRateJumpRatio
		if maxRatio <= 1 {
			maxRatio = DefaultMaxRateJumpRatio
		}
		var jumps []string
		for code, rate := range rates {
			prev, ok := cfg.PriorRates[code]
			if !ok || prev <= 0 || rate <= 0 || math.IsNaN(rate) || math.IsInf(rate, 0) {
				continue
			}
			ratio := rate / prev
			if ratio > maxRatio || ratio < 1/maxRatio {
				jumps = append(jumps, fmt.Sprintf("%s %.6g->%.6g (%.2fx)", code, prev, rate, ratio))
			}
		}
		if len(jumps) > 0 {
			sort.Strings(jumps)
			return fmt.Errorf("%w: %s", ErrAbsurdJump, strings.Join(jumps, ", "))
		}
	}
	return nil
}
