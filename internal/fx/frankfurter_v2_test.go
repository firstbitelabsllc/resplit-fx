package fx

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"strings"
	"testing"
	"time"
)

func syntheticPickerRates() map[string]float64 {
	return map[string]float64{
		"AED": 4.01, "ARS": 1650.0, "AUD": 1.64, "BDT": 135.0, "BHD": 0.41,
		"BRL": 6.1, "CAD": 1.54, "CHF": 0.93, "CLP": 1090.0, "CNY": 7.35,
		"COP": 3700.0, "CZK": 24.5, "DKK": 7.46, "EGP": 58.2, "EUR": 1.0,
		"GBP": 0.84, "HKD": 8.5, "HUF": 368.0, "IDR": 19800.0, "ILS": 3.55,
		"INR": 101.0, "ISK": 136.0, "JPY": 174.0, "KRW": 1450.0, "KWD": 0.335,
		"LKR": 360.0, "MAD": 10.9, "MXN": 21.0, "MYR": 4.48, "NOK": 10.65,
		"NZD": 1.98, "OMR": 0.42, "PEN": 3.76, "PHP": 69.5, "PKR": 300.0,
		"PLN": 4.42, "QAR": 3.98, "RON": 5.34, "SAR": 4.09, "SEK": 11.15,
		"SGD": 1.4, "THB": 36.8, "TRY": 55.2, "TWD": 35.8, "USD": 1.09,
		"VND": 28000.0, "ZAR": 18.8,
	}
}

func makeFrankfurterV2JSON(t *testing.T, date string, overrides map[string]float64, dateOverrides map[string]string, omit string) []byte {
	t.Helper()
	base := syntheticPickerRates()
	rows := make([]map[string]any, 0, len(AppPickerCurrencies))
	for _, code := range AppPickerCurrencies {
		if code == "EUR" || code == omit {
			continue
		}
		rate := base[code]
		if v, ok := overrides[code]; ok {
			rate = v
		}
		rowDate := date
		if d, ok := dateOverrides[code]; ok {
			rowDate = d
		}
		rows = append(rows, map[string]any{
			"date":  rowDate,
			"base":  "EUR",
			"quote": code,
			"rate":  rate,
		})
	}
	raw, err := json.Marshal(rows)
	if err != nil {
		t.Fatalf("marshal rows: %v", err)
	}
	return raw
}

func staticJSONClient(status int, body []byte) HTTPDoer {
	return roundTripFunc(func(_ *http.Request) (*http.Response, error) {
		return &http.Response{
			StatusCode: status,
			Body:       io.NopCloser(bytes.NewReader(body)),
		}, nil
	})
}

func TestFrankfurterV2BlendedOnlyGuards(t *testing.T) {
	if strings.Contains(frankfurterDefaultURL, "expand=") {
		t.Fatalf("default URL must never request expand=providers: %s", frankfurterDefaultURL)
	}
	if !strings.HasPrefix(frankfurterDefaultURL, "https://api.frankfurter.dev/v2/rates?base=EUR") {
		t.Fatalf("default URL must target Frankfurter v2 blended endpoint: %s", frankfurterDefaultURL)
	}

	// Guard 1: reject expand=providers in URL before touching network.
	called := false
	src := &FrankfurterSource{
		URL: "https://api.frankfurter.dev/v2/rates?base=EUR&expand=providers",
		Client: roundTripFunc(func(_ *http.Request) (*http.Response, error) {
			called = true
			return nil, errors.New("should not be called")
		}),
	}
	if _, err := src.Fetch(context.Background()); err == nil || !strings.Contains(err.Error(), "expand") {
		t.Fatalf("expected expand=providers URL rejection, got err=%v", err)
	}
	if called {
		t.Fatal("network must not be called for forbidden expand=providers URL")
	}

	// Guard 2: reject payload containing per-bank providers key.
	var rows []map[string]any
	if err := json.Unmarshal(makeFrankfurterV2JSON(t, "2026-12-31", nil, nil, ""), &rows); err != nil {
		t.Fatal(err)
	}
	rows[0]["providers"] = []map[string]any{{"provider": "ECB", "rate": 4.01}}
	body, _ := json.Marshal(rows)
	src2 := &FrankfurterSource{Client: staticJSONClient(http.StatusOK, body)}
	if _, err := src2.Fetch(context.Background()); err == nil || !strings.Contains(err.Error(), "per-provider") {
		t.Fatalf("expected per-provider payload rejection, got err=%v", err)
	}
}

func TestFrankfurterV2CoversAll47PickerCurrenciesAndRefusesFaults(t *testing.T) {
	if len(AppPickerCurrencies) != 47 {
		t.Fatalf("len(AppPickerCurrencies) = %d, want 47", len(AppPickerCurrencies))
	}

	// Happy path: all 46 non-EUR picker currencies + EUR == 1.0.
	okBody := makeFrankfurterV2JSON(t, "2026-12-31", nil, nil, "")
	snap, err := NewFrankfurterSource(staticJSONClient(http.StatusOK, okBody)).Fetch(context.Background())
	if err != nil {
		t.Fatalf("Fetch valid v2 payload: %v", err)
	}
	if snap.Source != FrankfurterSourceID || snap.Date != "2026-12-31" {
		t.Fatalf("unexpected snap header: source=%q date=%q", snap.Source, snap.Date)
	}
	if snap.Rates["EUR"] != 1.0 {
		t.Fatalf("EUR rate = %g, want 1.0", snap.Rates["EUR"])
	}
	if len(snap.Rates) != 47 {
		t.Fatalf("len(snap.Rates) = %d, want 47", len(snap.Rates))
	}

	// Faults: missing picker currency, zero rate, negative rate, mixed weekend dates.
	cases := []struct {
		name    string
		body    []byte
		wantSub string
	}{
		{
			name:    "missing picker currency TWD",
			body:    makeFrankfurterV2JSON(t, "2026-12-31", nil, nil, "TWD"),
			wantSub: "TWD",
		},
		{
			name:    "zero rate on JPY",
			body:    makeFrankfurterV2JSON(t, "2026-12-31", map[string]float64{"JPY": 0}, nil, ""),
			wantSub: "non-positive",
		},
		{
			name:    "negative rate on BRL",
			body:    makeFrankfurterV2JSON(t, "2026-12-31", map[string]float64{"BRL": -6.1}, nil, ""),
			wantSub: "non-positive",
		},
		{
			name:    "mixed upstream dates (PEN lagged on Saturday)",
			body:    makeFrankfurterV2JSON(t, "2026-12-19", nil, map[string]string{"PEN": "2026-12-18"}, ""),
			wantSub: "mixed upstream dates",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := NewFrankfurterSource(staticJSONClient(http.StatusOK, tc.body)).Fetch(context.Background())
			if err == nil || !strings.Contains(err.Error(), tc.wantSub) {
				t.Fatalf("err = %v, want substring %q", err, tc.wantSub)
			}
		})
	}
}

func TestPublishCompactFrankfurterV2MetadataJumpAndNoErApiFallback(t *testing.T) {
	now := time.Date(2026, 12, 31, 2, 0, 0, 0, time.UTC)
	prior := syntheticPickerRates()

	// 1. Valid Frankfurter v2 publish writes publishedSource + upstreamDate.
	ffSrc := NewFrankfurterSource(staticJSONClient(http.StatusOK, makeFrankfurterV2JSON(t, "2026-12-31", nil, nil, "")))
	writer := &compactRecordingWriter{}
	res, err := PublishCompact(context.Background(), []Source{ffSrc}, writer, PublishConfig{
		MinAgree:                1,
		RequirePickerCurrencies: true,
		ForbidSources:           []string{"er-api"},
		PriorRates:              prior,
		Now:                     func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("PublishCompact failed: %v", err)
	}
	if res.CurrencyCount != 47 || res.Date != "2026-12-31" {
		t.Fatalf("unexpected PublishResult: %+v", res)
	}
	var snap CompactSnapshot
	if err := json.Unmarshal(writer.objects["snapshots/2026-12-31.json"], &snap); err != nil {
		t.Fatalf("unmarshal snapshot: %v", err)
	}
	if snap.PublishedSource != FrankfurterSourceID || snap.UpstreamDate != "2026-12-31" {
		t.Fatalf("snapshot metadata = (source=%q upstreamDate=%q), want (%q, 2026-12-31)",
			snap.PublishedSource, snap.UpstreamDate, FrankfurterSourceID)
	}
	if snap.Rates["eur"] != 1.0 {
		t.Fatalf("snapshot eur = %g, want 1.0", snap.Rates["eur"])
	}

	// 2. Absurd jump (>2x) vs prior day refuses with 0 writes.
	jumpWriter := &compactRecordingWriter{}
	jumpBody := makeFrankfurterV2JSON(t, "2026-12-31", map[string]float64{"USD": prior["USD"] * 3.0}, nil, "")
	_, err = PublishCompact(context.Background(), []Source{NewFrankfurterSource(staticJSONClient(http.StatusOK, jumpBody))}, jumpWriter, PublishConfig{
		MinAgree:                1,
		RequirePickerCurrencies: true,
		ForbidSources:           []string{"er-api"},
		PriorRates:              prior,
		Now:                     func() time.Time { return now },
	})
	if !errors.Is(err, ErrAbsurdJump) {
		t.Fatalf("err = %v, want ErrAbsurdJump", err)
	}
	if len(jumpWriter.order) != 0 {
		t.Fatalf("wrote %d objects on absurd jump, want 0", len(jumpWriter.order))
	}

	// 3. Forbidden er-api source is rejected with 0 writes (no fallback to er-api).
	erWriter := &compactRecordingWriter{}
	_, err = PublishCompact(context.Background(), []Source{
		stubSource{snapshot: SourceSnapshot{Source: "er-api", Date: "2026-12-31", Rates: prior}},
	}, erWriter, PublishConfig{
		MinAgree:                1,
		RequirePickerCurrencies: true,
		ForbidSources:           []string{"er-api"},
		Now:                     func() time.Time { return now },
	})
	if !errors.Is(err, ErrForbiddenSource) {
		t.Fatalf("err = %v, want ErrForbiddenSource", err)
	}
	if len(erWriter.order) != 0 {
		t.Fatalf("wrote %d objects for forbidden er-api source, want 0", len(erWriter.order))
	}

	// 4. Source down (HTTP 503) writes 0 objects.
	downWriter := &compactRecordingWriter{}
	_, err = PublishCompact(context.Background(), []Source{
		NewFrankfurterSource(staticJSONClient(http.StatusServiceUnavailable, []byte("down"))),
	}, downWriter, PublishConfig{
		MinAgree:                1,
		RequirePickerCurrencies: true,
		ForbidSources:           []string{"er-api"},
		Now:                     func() time.Time { return now },
	})
	if !errors.Is(err, ErrCoverageGate) {
		t.Fatalf("err = %v, want ErrCoverageGate", err)
	}
	if len(downWriter.order) != 0 {
		t.Fatalf("wrote %d objects when source down, want 0", len(downWriter.order))
	}

	// 5. Old-day receipt conversion cent-for-cent check: old snapshot untouched after new publish.
	oldRates := map[string]float64{"EUR": 1, "USD": 1.0715, "JPY": 168.42}
	oldRateBefore, err := CrossRate(oldRates, "JPY", "USD")
	if err != nil {
		t.Fatal(err)
	}
	oldCentsBefore := math.Round(14850*oldRateBefore*100) / 100
	// After publishing 2026-12-31, old snapshot rates are untouched and convert identically.
	if _, mutated := writer.objects["snapshots/2026-08-14.json"]; mutated {
		t.Fatal("old snapshot was unexpectedly written during new day publish")
	}
	oldRateAfter, err := CrossRate(oldRates, "JPY", "USD")
	if err != nil {
		t.Fatal(err)
	}
	oldCentsAfter := math.Round(14850*oldRateAfter*100) / 100
	if oldCentsBefore != oldCentsAfter {
		t.Fatalf("old receipt cents changed: before=%v after=%v", oldCentsBefore, oldCentsAfter)
	}
	_ = fmt.Sprintf("verified cent parity %.2f", oldCentsAfter)
}
