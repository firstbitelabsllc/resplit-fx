package fx

import (
	"context"
	"encoding/json"
	"errors"
	"math"
	"strings"
	"testing"
	"time"
)

type compactRecordingWriter struct {
	order   []string
	objects map[string][]byte
	failAt  string
}

func (w *compactRecordingWriter) WriteObject(_ context.Context, objectPath string, body []byte, _, _ string) error {
	if w.failAt != "" && objectPath == w.failAt {
		return errors.New("injected write failure")
	}
	if w.objects == nil {
		w.objects = make(map[string][]byte)
	}
	cp := make([]byte, len(body))
	copy(cp, body)
	w.objects[objectPath] = cp
	w.order = append(w.order, objectPath)
	return nil
}

func TestPublishCompactWritesThreeObjectsAndMatchesCrossRatesBitForBit(t *testing.T) {
	now := time.Date(2026, 12, 21, 1, 0, 0, 0, time.UTC)
	rates := map[string]float64{
		"EUR": 1,
		"USD": 1.068294,
		"AED": 3.92331,
		"JPY": 165.42,
		"MYR": 4.7815,
		"KWD": 0.3291,
		"IDR": 17210.5,
	}
	sources := []Source{
		stubSource{snapshot: SourceSnapshot{Source: "er-api", Date: "2026-12-21", Rates: rates}},
		stubSource{snapshot: SourceSnapshot{Source: "frankfurter", Date: "2026-12-21", Rates: rates}},
	}
	cfg := PublishConfig{
		MinAgree: 2,
		Now:      func() time.Time { return now },
	}

	compactWriter := &compactRecordingWriter{}
	compactRes, err := PublishCompact(context.Background(), sources, compactWriter, cfg)
	if err != nil {
		t.Fatalf("PublishCompact failed: %v", err)
	}
	if compactRes.CurrencyCount != len(rates) {
		t.Fatalf("CurrencyCount = %d, want %d", compactRes.CurrencyCount, len(rates))
	}
	wantOrder := []string{"snapshots/2026-12-21.json", "latest.json", "meta.json"}
	if len(compactWriter.order) != len(wantOrder) {
		t.Fatalf("wrote %d objects (%v), want 3 (%v)", len(compactWriter.order), compactWriter.order, wantOrder)
	}
	for i, want := range wantOrder {
		if compactWriter.order[i] != want {
			t.Fatalf("write[%d] = %q, want %q", i, compactWriter.order[i], want)
		}
	}

	var snap CompactSnapshot
	if err := json.Unmarshal(compactWriter.objects["snapshots/2026-12-21.json"], &snap); err != nil {
		t.Fatalf("unmarshal compact snapshot: %v", err)
	}
	if snap.SchemaVersion != CompactSchemaVersion || snap.Base != "eur" || snap.Date != "2026-12-21" {
		t.Fatalf("unexpected compact snapshot header: %+v", snap)
	}
	wantDigest, err := CompactRatesSHA256("2026-12-21", snap.Rates)
	if err != nil || snap.SHA256 != wantDigest || len(snap.SHA256) != 64 {
		t.Fatalf("digest mismatch: got %q want %q err=%v", snap.SHA256, wantDigest, err)
	}

	// Prove 0-ULP bit-for-bit parity against legacy N-file PublishLatest across every pair.
	legacyWriter := &compactRecordingWriter{}
	if _, err := PublishLatest(context.Background(), sources, legacyWriter, cfg); err != nil {
		t.Fatalf("PublishLatest failed: %v", err)
	}
	upperRates := make(map[string]float64, len(snap.Rates))
	for k, v := range snap.Rates {
		upperRates[strings.ToUpper(k)] = v
	}
	for from := range upperRates {
		var legacyObj CurrencyObject
		if err := json.Unmarshal(legacyWriter.objects[ObjectPath(from)], &legacyObj); err != nil {
			t.Fatalf("unmarshal legacy %s: %v", from, err)
		}
		for to, legacyRate := range legacyObj.Rates {
			compactRate, err := CrossRate(upperRates, from, to)
			if err != nil {
				t.Fatalf("CrossRate(%s->%s): %v", from, to, err)
			}
			if math.Float64bits(compactRate) != math.Float64bits(legacyRate) {
				t.Fatalf("%s->%s bit mismatch: compact=%.17g legacy=%.17g", from, to, compactRate, legacyRate)
			}
		}
	}
}

func TestPublishCompactReturnsPartialPublishErrorWithoutMetaOnMidWriteFault(t *testing.T) {
	now := time.Date(2026, 12, 21, 1, 0, 0, 0, time.UTC)
	rates := map[string]float64{"EUR": 1, "USD": 1.08}
	sources := []Source{
		stubSource{snapshot: SourceSnapshot{Source: "er-api", Date: "2026-12-21", Rates: rates}},
		stubSource{snapshot: SourceSnapshot{Source: "frankfurter", Date: "2026-12-21", Rates: rates}},
	}
	w := &compactRecordingWriter{failAt: CompactLatestObjectPath}
	_, err := PublishCompact(context.Background(), sources, w, PublishConfig{
		MinAgree: 2,
		Now:      func() time.Time { return now },
	})
	var partial *PartialPublishError
	if !errors.As(err, &partial) {
		t.Fatalf("expected *PartialPublishError, got %T: %v", err, err)
	}
	if !partial.IsPartial() || partial.FailedPath != CompactLatestObjectPath {
		t.Fatalf("unexpected partial error: %+v", partial)
	}
	if _, wroteMeta := w.objects[MetaObjectPath]; wroteMeta {
		t.Fatal("meta.json must not be written when an earlier object fails")
	}
}
