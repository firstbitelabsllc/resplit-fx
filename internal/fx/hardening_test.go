package fx

import (
	"bytes"
	"context"
	"io"
	"math"
	"net/http"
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
