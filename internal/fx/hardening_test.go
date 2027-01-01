package fx

import (
	"bytes"
	"context"
	"errors"
	"io"
	"math"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"
)

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) Do(req *http.Request) (*http.Response, error) { return f(req) }

func TestGetJSONRejectsOversizedResponseInsteadOfTruncating(t *testing.T) {
	oversized := bytes.Repeat([]byte("a"), maxRatePayloadBytes+64)
	client := roundTripFunc(func(_ *http.Request) (*http.Response, error) {
		return &http.Response{
			StatusCode: http.StatusOK,
			Body:       io.NopCloser(bytes.NewReader(oversized)),
		}, nil
	})

	_, err := getJSON(context.Background(), client, "https://example.invalid/rates")
	if err == nil {
		t.Fatal("expected oversized response to fail closed")
	}
	if !strings.Contains(err.Error(), "exceeds") {
		t.Fatalf("err = %v, want explicit size limit error", err)
	}
}

func TestDefaultSourceClientsEnforceNonZeroTimeout(t *testing.T) {
	er := NewERAPISource(nil)
	erClient, ok := er.Client.(*http.Client)
	if !ok || erClient == http.DefaultClient || erClient.Timeout <= 0 {
		t.Fatalf("ERAPISource default client = %#v, want dedicated timeout-bounded *http.Client", er.Client)
	}

	ff := NewFrankfurterSource(nil)
	ffClient, ok := ff.Client.(*http.Client)
	if !ok || ffClient == http.DefaultClient || ffClient.Timeout <= 0 {
		t.Fatalf("FrankfurterSource default client = %#v, want dedicated timeout-bounded *http.Client", ff.Client)
	}
}

func TestMedianDoesNotOverflowNearMaxFloat64(t *testing.T) {
	nearMax := math.MaxFloat64 * 0.75
	got := median([]float64{nearMax, nearMax})
	if math.IsInf(got, 0) || math.IsNaN(got) || got != nearMax {
		t.Fatalf("median([%g, %g]) = %g, want %g without overflow", nearMax, nearMax, got, nearMax)
	}
}

func TestPublishLatestIgnoresNilSourceWithoutPanicking(t *testing.T) {
	now := time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)
	good := func(name string) Source {
		return stubSource{snapshot: SourceSnapshot{
			Source: name,
			Date:   "2026-12-21",
			Rates:  map[string]float64{"USD": 1.08, "JPY": 161.2},
		}}
	}

	writer := &stubWriter{}
	res, err := PublishLatest(context.Background(), []Source{nil, good("er-api"), good("frankfurter")}, writer, PublishConfig{
		MinAgree: 2,
		Now:      func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("PublishLatest with nil source entry failed: %v", err)
	}
	if res.CurrencyCount != 3 {
		t.Fatalf("CurrencyCount = %d, want 3", res.CurrencyCount)
	}
}

func TestReconcileRejectsAmbiguousEqualSizeSplit(t *testing.T) {
	// Four sources split 2-vs-2: neither cluster has a unique plurality,
	// so USD must fail quorum rather than silently picking the lower cluster.
	rates, failed, err := Reconcile([]SourceSnapshot{
		{Source: "a", Rates: map[string]float64{"USD": 1.00, "EUR": 1.0}},
		{Source: "b", Rates: map[string]float64{"USD": 1.00, "EUR": 1.0}},
		{Source: "c", Rates: map[string]float64{"USD": 2.00, "EUR": 1.0}},
		{Source: "d", Rates: map[string]float64{"USD": 2.00, "EUR": 1.0}},
	}, 2)
	if err != nil {
		t.Fatalf("Reconcile returned unexpected error: %v", err)
	}
	if got, ok := rates["USD"]; ok {
		t.Fatalf("2-vs-2 split unexpectedly passed quorum with USD=%g", got)
	}
	if !slices.Contains(failed, "USD") {
		t.Fatalf("USD missing from failed=%v on 2-vs-2 split", failed)
	}
	if rates["EUR"] != 1.0 {
		t.Fatalf("uncontested EUR = %g, want 1.0", rates["EUR"])
	}
}

func TestReconcileRejectsOverlappingEqualSizeTieAndAcceptsUniqueMajority(t *testing.T) {
	// Sliding tie: [1.000, 1.008] and [1.008, 1.016] each agree internally
	// within 0.5% of their own median, while the full triple exceeds 0.5%.
	rates, failed, err := Reconcile([]SourceSnapshot{
		{Source: "a", Rates: map[string]float64{"USD": 1.000}},
		{Source: "b", Rates: map[string]float64{"USD": 1.008}},
		{Source: "c", Rates: map[string]float64{"USD": 1.016}},
	}, 2)
	if err != nil {
		t.Fatalf("Reconcile returned unexpected error: %v", err)
	}
	if got, ok := rates["USD"]; ok {
		t.Fatalf("overlapping 2-vs-2 tie unexpectedly passed quorum with USD=%g", got)
	}
	if !slices.Contains(failed, "USD") {
		t.Fatalf("USD missing from failed=%v on overlapping tie", failed)
	}

	// Clear 3-vs-1 majority still passes cleanly.
	rates, failed, err = Reconcile([]SourceSnapshot{
		{Source: "a", Rates: map[string]float64{"USD": 1.00}},
		{Source: "b", Rates: map[string]float64{"USD": 1.00}},
		{Source: "c", Rates: map[string]float64{"USD": 1.00}},
		{Source: "d", Rates: map[string]float64{"USD": 2.00}},
	}, 2)
	if err != nil {
		t.Fatalf("Reconcile 3-vs-1 error: %v", err)
	}
	if rates["USD"] != 1.00 || len(failed) != 0 {
		t.Fatalf("3-vs-1 got rates=%v failed=%v, want USD=1.00 and empty failed", rates, failed)
	}
}

func TestReconcileRejectsDuplicateSourceNames(t *testing.T) {
	// Same provider (different case/whitespace) must not satisfy minAgree=2 alone.
	_, _, err := Reconcile([]SourceSnapshot{
		{Source: "er-api", Rates: map[string]float64{"USD": 1.08}},
		{Source: " ER-API ", Rates: map[string]float64{"USD": 1.08}},
	}, 2)
	if !errors.Is(err, ErrDuplicateSource) {
		t.Fatalf("duplicate source err = %v, want ErrDuplicateSource", err)
	}
}
