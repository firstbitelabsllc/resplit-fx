package obs

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"go.opentelemetry.io/otel/attribute"
	sdkmetric "go.opentelemetry.io/otel/sdk/metric"
	"go.opentelemetry.io/otel/sdk/metric/metricdata"
)

func collectMetrics(t *testing.T, reader *sdkmetric.ManualReader) metricdata.ResourceMetrics {
	t.Helper()
	var rm metricdata.ResourceMetrics
	if err := reader.Collect(context.Background(), &rm); err != nil {
		t.Fatalf("collect metrics: %v", err)
	}
	return rm
}

func findMetric(rm metricdata.ResourceMetrics, name string) (metricdata.Metrics, bool) {
	for _, sm := range rm.ScopeMetrics {
		for _, m := range sm.Metrics {
			if m.Name == name {
				return m, true
			}
		}
	}
	return metricdata.Metrics{}, false
}

func newTestRecorder(t *testing.T) (*Recorder, *sdkmetric.ManualReader) {
	t.Helper()
	reader := sdkmetric.NewManualReader()
	mp := sdkmetric.NewMeterProvider(sdkmetric.WithReader(reader))
	t.Cleanup(func() {
		_ = mp.Shutdown(context.Background())
	})
	rec, err := newRecorder(mp.Meter(instrumentationScope))
	if err != nil {
		t.Fatalf("newRecorder: %v", err)
	}
	return rec, reader
}

func TestSetupNilExportersIsNoopAndShutdownSafe(t *testing.T) {
	ctx := context.Background()
	tel, err := Setup(ctx, Config{
		ServiceName:    "resplit-fx-test",
		ServiceVersion: "test-sha",
		Environment:    "test",
	}, nil)
	if err != nil {
		t.Fatalf("Setup(nil exporters) returned error: %v", err)
	}
	if tel == nil {
		t.Fatal("Setup(nil exporters) returned nil Telemetry")
	}
	tel.RecordHTTPRequest(ctx, "/health", http.StatusOK, 5*time.Millisecond)
	tel.SetFXSnapshotAge(ctx, 10*time.Second)
	tel.SetFXSourceAvailable(ctx, "ecb", true)
	if tel.Tracer() == nil {
		t.Fatal("Tracer() returned nil")
	}
	if err := tel.Shutdown(ctx); err != nil {
		t.Fatalf("Shutdown returned error: %v", err)
	}
}

func TestNilTelemetryAndRecorderAreSafe(t *testing.T) {
	ctx := context.Background()
	var tel *Telemetry
	tel.RecordHTTPRequest(ctx, "/quote", http.StatusOK, time.Millisecond)
	tel.SetFXSnapshotAge(ctx, -5*time.Second)
	tel.SetFXSourceAvailable(ctx, "frankfurter", false)
	if tel.Tracer() == nil {
		t.Fatal("nil Telemetry.Tracer() returned nil")
	}
	if err := tel.Shutdown(ctx); err != nil {
		t.Fatalf("nil Telemetry.Shutdown() returned error: %v", err)
	}

	called := false
	h := tel.HTTPMiddleware(func(*http.Request) string { return "/health" })(
		http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			called = true
			w.WriteHeader(http.StatusNoContent)
		}),
	)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/health", nil))
	if !called || rec.Code != http.StatusNoContent {
		t.Fatalf("nil middleware did not pass through: called=%v code=%d", called, rec.Code)
	}
}

func TestHTTPMiddlewareStatusRecorderFirstStatusWinsAndUnwraps(t *testing.T) {
	rec, reader := newTestRecorder(t)

	// Case 1: Write commits implicit 200; a subsequent WriteHeader(500) must not
	// overwrite the recorded status class to 5xx.
	var unwrappedOK bool
	h1 := rec.HTTPMiddleware(func(*http.Request) string { return "/quote" })(
		http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			rc := http.NewResponseController(w)
			unwrappedOK = (rc.Flush() == nil)
			_, _ = w.Write([]byte("ok"))
			w.WriteHeader(http.StatusInternalServerError)
		}),
	)
	rr1 := httptest.NewRecorder()
	h1.ServeHTTP(rr1, httptest.NewRequest(http.MethodGet, "/quote", nil))
	if !unwrappedOK {
		t.Fatal("expected statusRecorder to support http.ResponseController unwrap/Flush")
	}

	// Case 2: Explicit WriteHeader(201) followed by WriteHeader(503) keeps 2xx.
	h2 := rec.HTTPMiddleware(func(*http.Request) string { return "/publish" })(
		http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			w.WriteHeader(http.StatusCreated)
			w.WriteHeader(http.StatusServiceUnavailable)
		}),
	)
	rr2 := httptest.NewRecorder()
	h2.ServeHTTP(rr2, httptest.NewRequest(http.MethodPost, "/publish", nil))

	rm := collectMetrics(t, reader)
	m, ok := findMetric(rm, "http_requests_total")
	if !ok {
		t.Fatal("missing http_requests_total metric")
	}
	sum, ok := m.Data.(metricdata.Sum[int64])
	if !ok {
		t.Fatalf("unexpected metric data type %T", m.Data)
	}
	for _, dp := range sum.DataPoints {
		route, _ := dp.Attributes.Value(attribute.Key("route"))
		cls, _ := dp.Attributes.Value(attribute.Key("status_class"))
		if cls.AsString() != "2xx" {
			t.Fatalf("route %s recorded status_class=%q, want 2xx", route.AsString(), cls.AsString())
		}
		if dp.Value != 1 {
			t.Fatalf("route %s count=%d, want 1", route.AsString(), dp.Value)
		}
	}
	if len(sum.DataPoints) != 2 {
		t.Fatalf("expected 2 data points, got %d", len(sum.DataPoints))
	}
}

func TestHTTPMiddlewareRecords5xxOnHandlerPanic(t *testing.T) {
	rec, reader := newTestRecorder(t)

	h := rec.HTTPMiddleware(func(*http.Request) string { return "/fx/reconcile" })(
		http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
			panic("upstream boom")
		}),
	)

	var recovered any
	func() {
		defer func() {
			recovered = recover()
		}()
		h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/fx/reconcile", nil))
	}()
	if recovered == nil {
		t.Fatal("expected panic to propagate to outer recovery middleware")
	}

	rm := collectMetrics(t, reader)
	m, ok := findMetric(rm, "http_requests_total")
	if !ok {
		t.Fatal("missing http_requests_total metric after panic")
	}
	sum := m.Data.(metricdata.Sum[int64])
	if len(sum.DataPoints) != 1 {
		t.Fatalf("expected 1 data point after panic, got %d", len(sum.DataPoints))
	}
	cls, _ := sum.DataPoints[0].Attributes.Value(attribute.Key("status_class"))
	if cls.AsString() != "5xx" || sum.DataPoints[0].Value != 1 {
		t.Fatalf("got status_class=%q value=%d, want 5xx/1", cls.AsString(), sum.DataPoints[0].Value)
	}
}

func TestGoldenSignalClampingAndStatusClasses(t *testing.T) {
	rec, reader := newTestRecorder(t)
	ctx := context.Background()

	rec.RecordHTTPRequest(ctx, "/health", http.StatusOK, -2*time.Second)
	rec.SetFXSnapshotAge(ctx, -30*time.Second)
	rec.SetFXSourceAvailable(ctx, "ecb", true)
	rec.SetFXSourceAvailable(ctx, "frankfurter", false)

	rm := collectMetrics(t, reader)

	durMetric, ok := findMetric(rm, "http_request_duration_seconds")
	if !ok {
		t.Fatal("missing http_request_duration_seconds metric")
	}
	hist := durMetric.Data.(metricdata.Histogram[float64])
	if len(hist.DataPoints) != 1 || hist.DataPoints[0].Sum != 0 {
		t.Fatalf("expected negative duration clamped to 0, got %+v", hist.DataPoints)
	}

	ageMetric, ok := findMetric(rm, "fx_snapshot_age_seconds")
	if !ok {
		t.Fatal("missing fx_snapshot_age_seconds metric")
	}
	ageGauge := ageMetric.Data.(metricdata.Gauge[float64])
	if len(ageGauge.DataPoints) != 1 || ageGauge.DataPoints[0].Value != 0 {
		t.Fatalf("expected negative snapshot age clamped to 0, got %+v", ageGauge.DataPoints)
	}

	srcMetric, ok := findMetric(rm, "fx_source_available")
	if !ok {
		t.Fatal("missing fx_source_available metric")
	}
	srcGauge := srcMetric.Data.(metricdata.Gauge[int64])
	gotSources := map[string]int64{}
	for _, dp := range srcGauge.DataPoints {
		src, _ := dp.Attributes.Value(attribute.Key("source"))
		gotSources[src.AsString()] = dp.Value
	}
	if gotSources["ecb"] != 1 || gotSources["frankfurter"] != 0 {
		t.Fatalf("unexpected source availability gauges: %+v", gotSources)
	}

	cases := []struct {
		code int
		want string
	}{
		{99, "unknown"},
		{100, "1xx"},
		{204, "2xx"},
		{302, "3xx"},
		{404, "4xx"},
		{503, "5xx"},
		{600, "unknown"},
	}
	for _, tc := range cases {
		if got := statusClass(tc.code); got != tc.want {
			t.Errorf("statusClass(%d) = %q, want %q", tc.code, got, tc.want)
		}
	}

	// Verify Shutdown joins errors cleanly on nil exporters wrapper.
	if err := (&Telemetry{}).Shutdown(ctx); err != nil && !errors.Is(err, context.Canceled) {
		t.Fatalf("empty Telemetry.Shutdown() returned unexpected error: %v", err)
	}
}
