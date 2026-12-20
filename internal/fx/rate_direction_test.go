package fx

import (
	"context"
	"encoding/json"
	"math"
	"slices"
	"testing"
	"time"
)

type recordingWriter struct {
	objects map[string][]byte
}

func (w *recordingWriter) WriteObject(_ context.Context, path string, body []byte, _, _ string) error {
	if w.objects == nil {
		w.objects = make(map[string][]byte)
	}
	cp := make([]byte, len(body))
	copy(cp, body)
	w.objects[path] = cp
	return nil
}

func assertNear(t *testing.T, label string, got, want, tol float64) {
	t.Helper()
	if math.Abs(got-want) > tol {
		t.Fatalf("%s = %.12g, want %.12g (tol %.1e)", label, got, want, tol)
	}
}

func TestCrossRateNumericDirection(t *testing.T) {
	// Asymmetric base-USD table: 1 USD = 0.8 EUR = 160 JPY.
	// Inverting toRate/fromRate produces a different value for every non-identity pair.
	rates := map[string]float64{
		"USD": 1,
		"EUR": 0.8,
		"JPY": 160,
	}
	tests := []struct {
		name     string
		from, to string
		want     float64
	}{
		{name: "EUR to JPY", from: "EUR", to: "JPY", want: 200},
		{name: "JPY to EUR", from: "JPY", to: "EUR", want: 0.005},
		{name: "base to EUR", from: "USD", to: "EUR", want: 0.8},
		{name: "EUR to base", from: "EUR", to: "USD", want: 1.25},
		{name: "base to JPY", from: "USD", to: "JPY", want: 160},
		{name: "JPY to base", from: "JPY", to: "USD", want: 0.00625},
		{name: "identity USD", from: "USD", to: "USD", want: 1},
		{name: "identity JPY", from: "JPY", to: "JPY", want: 1},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, err := CrossRate(rates, tc.from, tc.to)
			if err != nil {
				t.Fatalf("CrossRate(%s->%s): %v", tc.from, tc.to, err)
			}
			assertNear(t, tc.from+"->"+tc.to, got, tc.want, 1e-12)
		})
	}
}

func TestCrossRateRealCurrencyDirections(t *testing.T) {
	// Real-looking EUR-base rates covering 0-decimal (JPY), 3-decimal (KWD),
	// and very small unit-value (VND, IDR) currencies. Asserts direction only.
	rates := map[string]float64{
		"EUR": 1,
		"USD": 1.08,
		"JPY": 165.0,
		"KWD": 0.332,
		"VND": 27500.0,
		"IDR": 17200.0,
	}
	tests := []struct {
		name     string
		from, to string
		min, max float64
	}{
		{name: "USD to JPY > 100", from: "USD", to: "JPY", min: 100, max: 250},
		{name: "JPY to USD < 0.01", from: "JPY", to: "USD", min: 0.001, max: 0.01},
		{name: "USD to KWD < 1", from: "USD", to: "KWD", min: 0.2, max: 0.5},
		{name: "KWD to USD > 1", from: "KWD", to: "USD", min: 2, max: 5},
		{name: "USD to VND > 10000", from: "USD", to: "VND", min: 10000, max: 40000},
		{name: "VND to USD < 0.0001", from: "VND", to: "USD", min: 1e-6, max: 1e-4},
		{name: "USD to IDR > 10000", from: "USD", to: "IDR", min: 10000, max: 25000},
		{name: "IDR to USD < 0.0001", from: "IDR", to: "USD", min: 1e-6, max: 1e-4},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			fwd, err := CrossRate(rates, tc.from, tc.to)
			if err != nil {
				t.Fatalf("CrossRate(%s->%s): %v", tc.from, tc.to, err)
			}
			if fwd <= tc.min || fwd >= tc.max {
				t.Fatalf("%s->%s = %g, want in (%g, %g)", tc.from, tc.to, fwd, tc.min, tc.max)
			}
			rev, err := CrossRate(rates, tc.to, tc.from)
			if err != nil {
				t.Fatalf("CrossRate(%s->%s): %v", tc.to, tc.from, err)
			}
			assertNear(t, tc.from+"<->"+tc.to+" product", fwd*rev, 1, 1e-12)
		})
	}
}

func TestPublishLatestWritesDirectedPairRates(t *testing.T) {
	// Agreeing pair medians give EUR-base: 1 EUR = 1.25 USD = 200 JPY (1 USD = 0.8 EUR = 160 JPY).
	// A third outlier source must not pull the published rates.
	sources := []Source{
		stubSource{snapshot: SourceSnapshot{Source: "ecb", Date: "2026-11-19", Rates: map[string]float64{"USD": 1.249, "JPY": 199.8}}},
		stubSource{snapshot: SourceSnapshot{Source: "oxr", Date: "2026-11-19", Rates: map[string]float64{"USD": 1.251, "JPY": 200.2}}},
		stubSource{snapshot: SourceSnapshot{Source: "bad", Date: "2026-11-19", Rates: map[string]float64{"USD": 2.50, "JPY": 50.0}}},
	}
	writer := &recordingWriter{}
	now := time.Date(2026, 11, 19, 12, 0, 0, 0, time.UTC)
	res, err := PublishLatest(context.Background(), sources, writer, PublishConfig{
		MinAgree: 2,
		Now:      func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("PublishLatest: %v", err)
	}
	if res.CurrencyCount != 3 || len(writer.objects) != 4 {
		t.Fatalf("wrote %d objects (count=%d), want 3 currencies + meta.json", len(writer.objects), res.CurrencyCount)
	}
	if _, ok := writer.objects[MetaObjectPath]; !ok {
		t.Fatalf("missing completion manifest %s", MetaObjectPath)
	}

	decoded := make(map[string]CurrencyObject, 3)
	for _, code := range []string{"EUR", "USD", "JPY"} {
		raw, ok := writer.objects[ObjectPath(code)]
		if !ok {
			t.Fatalf("missing published object %s", ObjectPath(code))
		}
		var obj CurrencyObject
		if err := json.Unmarshal(raw, &obj); err != nil {
			t.Fatalf("unmarshal %s: %v", code, err)
		}
		if obj.Base != code {
			t.Fatalf("%s object Base = %q, want %q", ObjectPath(code), obj.Base, code)
		}
		assertNear(t, code+" self-rate", obj.Rates[code], 1, 1e-12)
		decoded[code] = obj
	}

	for _, tc := range []struct {
		from, to string
		want     float64
	}{
		{"EUR", "USD", 1.25}, {"USD", "EUR", 0.8},
		{"EUR", "JPY", 200}, {"JPY", "EUR", 0.005},
		{"USD", "JPY", 160}, {"JPY", "USD", 0.00625},
	} {
		got := decoded[tc.from].Rates[tc.to]
		assertNear(t, tc.from+"->"+tc.to, got, tc.want, 1e-12)
		rev := decoded[tc.to].Rates[tc.from]
		assertNear(t, tc.from+"<->"+tc.to+" reciprocal", got*rev, 1, 1e-12)
	}
}

func TestReconcileQuorumAgreementAndOutlierRejection(t *testing.T) {
	tests := []struct {
		name       string
		snaps      []SourceSnapshot
		wantRate   float64
		wantQuorum bool
	}{
		{
			name: "valid sources disagreeing beyond tolerance fail quorum",
			snaps: []SourceSnapshot{
				{Source: "a", Rates: map[string]float64{"USD": 1.00}},
				{Source: "b", Rates: map[string]float64{"USD": 1.05}},
			},
			wantQuorum: false,
		},
		{
			name: "two sources within tolerance reach quorum at median",
			snaps: []SourceSnapshot{
				{Source: "a", Rates: map[string]float64{"USD": 100.0}},
				{Source: "b", Rates: map[string]float64{"USD": 100.4}},
			},
			wantRate:   100.2,
			wantQuorum: true,
		},
		{
			name: "exact tolerance boundary agrees (relDiff(200, 201) == 0.005)",
			snaps: []SourceSnapshot{
				{Source: "a", Rates: map[string]float64{"USD": 200.0}},
				{Source: "b", Rates: map[string]float64{"USD": 202.0}},
			},
			wantRate:   201.0,
			wantQuorum: true,
		},
		{
			name: "just past tolerance boundary fails quorum (relDiff == 0.00505)",
			snaps: []SourceSnapshot{
				{Source: "a", Rates: map[string]float64{"USD": 200.0}},
				{Source: "b", Rates: map[string]float64{"USD": 202.02}},
			},
			wantQuorum: false,
		},
		{
			name: "two agreeing sources plus one outlier publish agreeing median",
			snaps: []SourceSnapshot{
				{Source: "a", Rates: map[string]float64{"USD": 100.0}},
				{Source: "b", Rates: map[string]float64{"USD": 100.4}},
				{Source: "c", Rates: map[string]float64{"USD": 150.0}},
			},
			wantRate:   100.2,
			wantQuorum: true,
		},
		{
			name: "three agreeing sources publish middle value",
			snaps: []SourceSnapshot{
				{Source: "a", Rates: map[string]float64{"USD": 100.0}},
				{Source: "b", Rates: map[string]float64{"USD": 100.2}},
				{Source: "c", Rates: map[string]float64{"USD": 100.4}},
			},
			wantRate:   100.2,
			wantQuorum: true,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			rates, failed, err := Reconcile(tc.snaps, 2)
			if err != nil {
				t.Fatalf("Reconcile: %v", err)
			}
			got, ok := rates["USD"]
			if tc.wantQuorum {
				if !ok {
					t.Fatalf("USD missed quorum (failed=%v), want rate %g", failed, tc.wantRate)
				}
				if slices.Contains(failed, "USD") {
					t.Fatalf("USD listed in failed=%v despite reaching quorum", failed)
				}
				assertNear(t, "USD reconciled", got, tc.wantRate, 1e-12)
			} else {
				if ok {
					t.Fatalf("USD unexpectedly reached quorum with rate %g", got)
				}
				if !slices.Contains(failed, "USD") {
					t.Fatalf("USD missing from failed=%v", failed)
				}
			}
		})
	}
}
