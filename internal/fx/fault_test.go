package fx

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"slices"
	"sync"
	"testing"
	"time"
)

type stubSource struct {
	snapshot SourceSnapshot
	err      error
}

func (s stubSource) Fetch(context.Context) (SourceSnapshot, error) {
	return s.snapshot, s.err
}

type stubWriter struct {
	paths int
}

func (w *stubWriter) WriteObject(context.Context, string, []byte, string, string) error {
	w.paths++
	return nil
}

func TestCrossRateRejectsMissingNonFiniteAndOverflowingRates(t *testing.T) {
	tests := []struct {
		name  string
		rates map[string]float64
		want  error
	}{
		{name: "missing source", rates: map[string]float64{"USD": 1.1}, want: ErrUnknownCurrency},
		{name: "missing target", rates: map[string]float64{"JPY": 160}, want: ErrUnknownCurrency},
		{name: "zero", rates: map[string]float64{"USD": 0, "JPY": 160}},
		{name: "negative", rates: map[string]float64{"USD": -1.1, "JPY": 160}},
		{name: "nan", rates: map[string]float64{"USD": math.NaN(), "JPY": 160}},
		{name: "infinity", rates: map[string]float64{"USD": math.Inf(1), "JPY": 160}},
		{name: "overflowing ratio", rates: map[string]float64{"USD": math.SmallestNonzeroFloat64, "JPY": math.MaxFloat64}},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			_, err := CrossRate(tc.rates, "USD", "JPY")
			if err == nil {
				t.Fatal("expected invalid FX input to fail closed")
			}
			if tc.want != nil && !errors.Is(err, tc.want) {
				t.Fatalf("err = %v, want %v", err, tc.want)
			}
		})
	}
}

func TestCrossRateHandlesZeroAndThreeDecimalCurrenciesDeterministically(t *testing.T) {
	rates := map[string]float64{
		"EUR": 1,
		"USD": 1.08,
		"JPY": 161.2,
		"KRW": 1_480.0,
		"KWD": 0.332,
		"BHD": 0.407,
	}
	for _, pair := range [][2]string{{"JPY", "KRW"}, {"USD", "EUR"}, {"KWD", "BHD"}} {
		first, err := CrossRate(rates, pair[0], pair[1])
		if err != nil {
			t.Fatalf("%s->%s: %v", pair[0], pair[1], err)
		}
		second, err := CrossRate(rates, pair[0], pair[1])
		if err != nil || first != second || !validRate(first) {
			t.Fatalf("%s->%s = %v then %v, err=%v", pair[0], pair[1], first, second, err)
		}
	}
}

func TestReconcileDropsNonFiniteVotesAndReportsMissingCurrencyQuorum(t *testing.T) {
	rates, failed, err := Reconcile([]SourceSnapshot{
		{Source: "a", Rates: map[string]float64{"USD": 1.08, "JPY": math.NaN(), "KWD": 0}},
		{Source: "b", Rates: map[string]float64{"USD": 1.081, "JPY": math.Inf(1), "KWD": 0.332}},
		{Source: "c", Rates: map[string]float64{"USD": 1.079, "JPY": -1, "KWD": -1}},
	}, 2)
	if err != nil {
		t.Fatal(err)
	}
	if got, want := rates["USD"], 1.08; got != want {
		t.Fatalf("USD median = %v, want %v", got, want)
	}
	if _, ok := rates["JPY"]; ok {
		t.Fatal("non-finite JPY votes must not produce a rate")
	}
	if _, ok := rates["KWD"]; ok {
		t.Fatal("a single KWD vote must not pass a two-source quorum")
	}
	if len(failed) != 1 || failed[0] != "KWD" {
		t.Fatalf("failed = %v, want [KWD]", failed)
	}
}

func TestPublishLatestRefusesStaleOrMissingCoverageWithoutWriting(t *testing.T) {
	now := time.Date(2026, 11, 19, 12, 0, 0, 0, time.UTC)
	good := func(source, date string) stubSource {
		return stubSource{snapshot: SourceSnapshot{
			Source: source,
			Date:   date,
			Rates:  map[string]float64{"USD": 1.08, "JPY": 161.2},
		}}
	}
	for _, tc := range []struct {
		name string
		from []Source
		want error
	}{
		{name: "stale", from: []Source{good("a", "2026-01-01"), good("b", "2026-01-01")}, want: ErrStaleGate},
		{name: "missing coverage", from: []Source{good("a", "2026-11-19")}, want: ErrCoverageGate},
	} {
		t.Run(tc.name, func(t *testing.T) {
			writer := &stubWriter{}
			_, err := PublishLatest(context.Background(), tc.from, writer, PublishConfig{
				MinAgree:   2,
				Now:        func() time.Time { return now },
				MaxRateAge: 24 * time.Hour,
			})
			if err == nil || !errors.Is(err, tc.want) {
				t.Fatalf("err = %v, want %v", err, tc.want)
			}
			if writer.paths != 0 {
				t.Fatalf("wrote %d objects on a gate failure", writer.paths)
			}
		})
	}
}

func TestPublishLatestPrecomputesCrossRateEdgeCurrencies(t *testing.T) {
	snapshot := func(source string) stubSource {
		return stubSource{snapshot: SourceSnapshot{
			Source: source,
			Date:   "2026-11-19",
			Rates: map[string]float64{
				"USD": 1.08,
				"JPY": 161.2,
				"KRW": 1_480,
				"KWD": 0.332,
				"BHD": 0.407,
			},
		}}
	}
	writer := &stubWriter{}
	result, err := PublishLatest(context.Background(), []Source{snapshot("a"), snapshot("b")}, writer, PublishConfig{
		MinAgree: 2,
		Now:      func() time.Time { return time.Date(2026, 11, 19, 12, 0, 0, 0, time.UTC) },
	})
	if err != nil {
		t.Fatal(err)
	}
	if result.CurrencyCount != 6 || writer.paths != result.CurrencyCount+1 {
		t.Fatalf("currency count=%d writes=%d, want 6 currencies + 1 meta.json", result.CurrencyCount, writer.paths)
	}
}

func TestPublishLatestExcludesStaleAndUndatedSnapshotsFromQuorumAndVoting(t *testing.T) {
	now := time.Date(2026, 11, 19, 12, 0, 0, 0, time.UTC)
	snap := func(source, date string, usd float64) stubSource {
		return stubSource{snapshot: SourceSnapshot{
			Source: source,
			Date:   date,
			Rates:  map[string]float64{"USD": usd},
		}}
	}

	t.Run("one fresh plus one stale cannot satisfy MinAgree=2", func(t *testing.T) {
		writer := &stubWriter{}
		res, err := PublishLatest(context.Background(), []Source{
			snap("fresh-a", "2026-11-19", 1.08),
			snap("stale-b", "2026-11-01", 1.08),
		}, writer, PublishConfig{
			MinAgree:   2,
			MaxRateAge: 24 * time.Hour,
			Now:        func() time.Time { return now },
		})
		if !errors.Is(err, ErrCoverageGate) {
			t.Fatalf("err = %v, want ErrCoverageGate", err)
		}
		if writer.paths != 0 {
			t.Fatalf("wrote %d objects, want 0", writer.paths)
		}
		if !slices.Equal(res.Sources, []string{"fresh-a"}) {
			t.Fatalf("res.Sources = %v, want [fresh-a]", res.Sources)
		}
	})

	t.Run("blank and unparseable dates fail closed by default", func(t *testing.T) {
		cases := []struct {
			name        string
			sources     []Source
			wantErr     error
			wantSources []string
		}{
			{
				name: "one fresh plus one blank date",
				sources: []Source{
					snap("fresh-a", "2026-11-19", 1.08),
					snap("blank-b", "", 1.08),
				},
				wantErr:     ErrCoverageGate,
				wantSources: []string{"fresh-a"},
			},
			{
				name: "one fresh plus one unparseable date",
				sources: []Source{
					snap("fresh-a", "2026-11-19", 1.08),
					snap("bad-date-b", "not-a-date", 1.08),
				},
				wantErr:     ErrCoverageGate,
				wantSources: []string{"fresh-a"},
			},
			{
				name: "all blank or unparseable dates",
				sources: []Source{
					snap("blank-a", "", 1.08),
					snap("bad-date-b", "yesterday", 1.08),
				},
				wantErr:     ErrStaleGate,
				wantSources: nil,
			},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				writer := &stubWriter{}
				res, err := PublishLatest(context.Background(), tc.sources, writer, PublishConfig{
					MinAgree:   2,
					MaxRateAge: 24 * time.Hour,
					Now:        func() time.Time { return now },
				})
				if !errors.Is(err, tc.wantErr) {
					t.Fatalf("err = %v, want %v", err, tc.wantErr)
				}
				if writer.paths != 0 {
					t.Fatalf("wrote %d objects, want 0", writer.paths)
				}
				if !slices.Equal(res.Sources, tc.wantSources) {
					t.Fatalf("res.Sources = %v, want %v", res.Sources, tc.wantSources)
				}
			})
		}
	})

	t.Run("stale and undated third snapshots cannot vote in Reconcile or appear in provenance", func(t *testing.T) {
		writer := &recordingWriter{}
		// Fresh sources agree at 1.000 and 1.002 (median = 1.001).
		// Stale and undated sources sit at 1.004 (within 0.5% tolerance) so if
		// they were allowed into Reconcile they would pull the median upward.
		res, err := PublishLatest(context.Background(), []Source{
			snap("fresh-a", "2026-11-19", 1.000),
			snap("fresh-b", "2026-11-19", 1.002),
			snap("stale-c", "2026-10-01", 1.004),
			snap("undated-d", "", 1.004),
		}, writer, PublishConfig{
			MinAgree:   2,
			MaxRateAge: 24 * time.Hour,
			Now:        func() time.Time { return now },
		})
		if err != nil {
			t.Fatalf("PublishLatest: %v", err)
		}
		if !slices.Equal(res.Sources, []string{"fresh-a", "fresh-b"}) {
			t.Fatalf("res.Sources = %v, want [fresh-a fresh-b]", res.Sources)
		}
		var eur CurrencyObject
		if err := json.Unmarshal(writer.objects[ObjectPath("EUR")], &eur); err != nil {
			t.Fatalf("unmarshal EUR: %v", err)
		}
		if !slices.Equal(eur.Sources, []string{"fresh-a", "fresh-b"}) {
			t.Fatalf("published eur.Sources = %v, want [fresh-a fresh-b]", eur.Sources)
		}
		if math.Abs(eur.Rates["USD"]-1.001) > 1e-12 {
			t.Fatalf("published EUR->USD = %.12g, want 1.001 (stale/undated snapshots must not vote)", eur.Rates["USD"])
		}
	})

	t.Run("explicit AllowUndatedSources permits only allowlisted undated source", func(t *testing.T) {
		writer := &recordingWriter{}
		res, err := PublishLatest(context.Background(), []Source{
			snap("fresh-a", "2026-11-19", 1.000),
			snap("allowlisted-b", "", 1.002),
			snap("unlisted-c", "", 1.004),
		}, writer, PublishConfig{
			MinAgree:            2,
			MaxRateAge:          24 * time.Hour,
			AllowUndatedSources: []string{"allowlisted-b"},
			Now:                 func() time.Time { return now },
		})
		if err != nil {
			t.Fatalf("PublishLatest: %v", err)
		}
		if !slices.Equal(res.Sources, []string{"allowlisted-b", "fresh-a"}) {
			t.Fatalf("res.Sources = %v, want [allowlisted-b fresh-a]", res.Sources)
		}
	})
}

type orderedFaultWriter struct {
	mu      sync.Mutex
	order   []string
	objects map[string][]byte
	onWrite func(path string, writtenSoFar int) error
}

func (w *orderedFaultWriter) WriteObject(ctx context.Context, path string, body []byte, _, _ string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	w.mu.Lock()
	writtenSoFar := len(w.order)
	cb := w.onWrite
	w.mu.Unlock()

	if cb != nil {
		if err := cb(path, writtenSoFar); err != nil {
			return err
		}
	}

	w.mu.Lock()
	defer w.mu.Unlock()
	if w.objects == nil {
		w.objects = make(map[string][]byte)
	}
	cp := make([]byte, len(body))
	copy(cp, body)
	w.objects[path] = cp
	w.order = append(w.order, path)
	return nil
}

func (w *orderedFaultWriter) writtenOrder() []string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return append([]string(nil), w.order...)
}

func TestPublishLatestWritesMetaStrictlyLastAndExposesManifest(t *testing.T) {
	now := time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC)
	sources := []Source{
		stubSource{snapshot: SourceSnapshot{Source: "er-api", Date: "2026-12-19", Rates: map[string]float64{"USD": 1.08, "JPY": 161.0, "KWD": 0.33}}},
		stubSource{snapshot: SourceSnapshot{Source: "frankfurter", Date: "2026-12-19", Rates: map[string]float64{"USD": 1.08, "JPY": 161.0}}},
	}
	writer := &orderedFaultWriter{}
	res, err := PublishLatest(context.Background(), sources, writer, PublishConfig{
		MinAgree: 2,
		Now:      func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("PublishLatest: %v", err)
	}
	wantOrder := []string{
		ObjectPath("EUR"),
		ObjectPath("JPY"),
		ObjectPath("USD"),
		MetaObjectPath,
	}
	if got := writer.writtenOrder(); !slices.Equal(got, wantOrder) {
		t.Fatalf("write order = %v, want %v (meta.json must be strictly last)", got, wantOrder)
	}
	if res.CurrencyCount != 3 {
		t.Fatalf("CurrencyCount = %d, want 3", res.CurrencyCount)
	}

	var manifest PublishManifest
	if err := json.Unmarshal(writer.objects[MetaObjectPath], &manifest); err != nil {
		t.Fatalf("unmarshal meta.json: %v", err)
	}
	if manifest.Base != "EUR" || manifest.Date != "2026-12-19" || manifest.CurrencyCount != 3 {
		t.Fatalf("manifest = %+v, want Base=EUR Date=2026-12-19 CurrencyCount=3", manifest)
	}
	if !slices.Equal(manifest.Currencies, []string{"EUR", "JPY", "USD"}) {
		t.Fatalf("manifest.Currencies = %v, want [EUR JPY USD]", manifest.Currencies)
	}
	if !slices.Equal(manifest.Sources, []string{"er-api", "frankfurter"}) {
		t.Fatalf("manifest.Sources = %v, want [er-api frankfurter]", manifest.Sources)
	}
	if !slices.Equal(manifest.FailedQuorum, []string{"KWD"}) {
		t.Fatalf("manifest.FailedQuorum = %v, want [KWD]", manifest.FailedQuorum)
	}
}

func TestPublishLatestMidPublishWriteErrorReturnsPartialErrorWithoutMeta(t *testing.T) {
	now := time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC)
	sources := []Source{
		stubSource{snapshot: SourceSnapshot{Source: "a", Date: "2026-12-19", Rates: map[string]float64{"USD": 1.08, "JPY": 161.0}}},
		stubSource{snapshot: SourceSnapshot{Source: "b", Date: "2026-12-19", Rates: map[string]float64{"USD": 1.08, "JPY": 161.0}}},
	}
	gcsErr := errors.New("gcs transient 503")

	cases := []struct {
		name          string
		failPath      string
		wantPartial   bool
		wantWritten   []string
		wantRemaining []string
	}{
		{
			name:          "first currency write failure is non-partial and omits meta.json",
			failPath:      ObjectPath("EUR"),
			wantPartial:   false,
			wantWritten:   nil,
			wantRemaining: []string{ObjectPath("JPY"), ObjectPath("USD"), MetaObjectPath},
		},
		{
			name:          "mid-publish currency write failure reports exact partial state without meta.json",
			failPath:      ObjectPath("JPY"),
			wantPartial:   true,
			wantWritten:   []string{ObjectPath("EUR")},
			wantRemaining: []string{ObjectPath("USD"), MetaObjectPath},
		},
		{
			name:          "meta.json write failure reports all currencies written and empty remaining",
			failPath:      MetaObjectPath,
			wantPartial:   true,
			wantWritten:   []string{ObjectPath("EUR"), ObjectPath("JPY"), ObjectPath("USD")},
			wantRemaining: nil,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			writer := &orderedFaultWriter{
				onWrite: func(path string, _ int) error {
					if path == tc.failPath {
						return gcsErr
					}
					return nil
				},
			}
			_, err := PublishLatest(context.Background(), sources, writer, PublishConfig{
				MinAgree: 2,
				Now:      func() time.Time { return now },
			})
			if !errors.Is(err, gcsErr) {
				t.Fatalf("err = %v, want wrapped %v", err, gcsErr)
			}
			var partial *PartialPublishError
			if !errors.As(err, &partial) {
				t.Fatalf("err = %T (%v), want *PartialPublishError", err, err)
			}
			if partial.IsPartial() != tc.wantPartial {
				t.Fatalf("IsPartial() = %v, want %v", partial.IsPartial(), tc.wantPartial)
			}
			if partial.FailedPath != tc.failPath {
				t.Fatalf("FailedPath = %q, want %q", partial.FailedPath, tc.failPath)
			}
			if !slices.Equal(partial.WrittenPaths, tc.wantWritten) {
				t.Fatalf("WrittenPaths = %v, want %v", partial.WrittenPaths, tc.wantWritten)
			}
			if !slices.Equal(partial.RemainingPaths, tc.wantRemaining) {
				t.Fatalf("RemainingPaths = %v, want %v", partial.RemainingPaths, tc.wantRemaining)
			}
			if slices.Contains(writer.writtenOrder(), MetaObjectPath) {
				t.Fatalf("meta.json was unexpectedly written on failed publish: order=%v", writer.writtenOrder())
			}
		})
	}
}

func TestPublishLatestMidPublishContextCancellationStopsBeforeMeta(t *testing.T) {
	now := time.Date(2026, 12, 19, 12, 0, 0, 0, time.UTC)
	sources := []Source{
		stubSource{snapshot: SourceSnapshot{Source: "a", Date: "2026-12-19", Rates: map[string]float64{"USD": 1.08, "JPY": 161.0}}},
		stubSource{snapshot: SourceSnapshot{Source: "b", Date: "2026-12-19", Rates: map[string]float64{"USD": 1.08, "JPY": 161.0}}},
	}

	t.Run("deterministic cancellation after first currency object", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()

		var cancelOnce sync.Once
		writer := &orderedFaultWriter{
			onWrite: func(path string, _ int) error {
				if path == ObjectPath("EUR") {
					// Cancel immediately after EUR succeeds so JPY sees cancelled ctx.
					cancelOnce.Do(cancel)
				}
				return nil
			},
		}
		_, err := PublishLatest(ctx, sources, writer, PublishConfig{
			MinAgree: 2,
			Now:      func() time.Time { return now },
		})
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v, want context.Canceled", err)
		}
		var partial *PartialPublishError
		if !errors.As(err, &partial) {
			t.Fatalf("err = %T (%v), want *PartialPublishError", err, err)
		}
		if !partial.IsPartial() {
			t.Fatal("expected IsPartial() == true after EUR succeeded")
		}
		if !slices.Equal(partial.WrittenPaths, []string{ObjectPath("EUR")}) {
			t.Fatalf("WrittenPaths = %v, want [%s]", partial.WrittenPaths, ObjectPath("EUR"))
		}
		if partial.FailedPath != ObjectPath("JPY") {
			t.Fatalf("FailedPath = %q, want %q", partial.FailedPath, ObjectPath("JPY"))
		}
		if !slices.Equal(partial.RemainingPaths, []string{ObjectPath("USD"), MetaObjectPath}) {
			t.Fatalf("RemainingPaths = %v, want [%s %s]", partial.RemainingPaths, ObjectPath("USD"), MetaObjectPath)
		}
		if slices.Contains(writer.writtenOrder(), MetaObjectPath) {
			t.Fatalf("meta.json must never be written after mid-publish cancellation: %v", writer.writtenOrder())
		}
	})

	t.Run("concurrent goroutine cancellation stays race-free and never writes meta.json after failure", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		firstWritten := make(chan struct{})
		var closeOnce sync.Once
		doneCancel := make(chan struct{})
		go func() {
			defer close(doneCancel)
			<-firstWritten
			cancel()
		}()

		writer := &orderedFaultWriter{
			onWrite: func(path string, _ int) error {
				if path == ObjectPath("EUR") {
					closeOnce.Do(func() { close(firstWritten) })
				}
				if path == ObjectPath("JPY") {
					<-doneCancel
					return ctx.Err()
				}
				return nil
			},
		}
		_, err := PublishLatest(ctx, sources, writer, PublishConfig{
			MinAgree: 2,
			Now:      func() time.Time { return now },
		})
		<-doneCancel
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("err = %v, want context.Canceled", err)
		}
		var partial *PartialPublishError
		if !errors.As(err, &partial) {
			t.Fatalf("err = %T (%v), want *PartialPublishError", err, err)
		}
		if slices.Contains(writer.writtenOrder(), MetaObjectPath) {
			t.Fatalf("meta.json unexpectedly written under concurrent cancellation: %v", writer.writtenOrder())
		}
	})
}
