package httpx

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestRequestCorrelationAndPrivateCompletion(t *testing.T) {
	const pii = "PRIVATE_CANARY_Example_Person_4111111111111111_image_provider"
	for _, tc := range []struct {
		name, trace, legacy, path string
		status                    int
		panicValue                bool
	}{
		{"trace wins", "fx-123_abc:xyz.1", "legacy-123", "/fx/reconcile", 200, false},
		{"legacy", "", "legacy-123", "/fx/cross", 400, false},
		{"invalid", "bad id " + pii, strings.Repeat("x", 97), "/" + pii, 401, false},
		{"panic", "trace-panic", "", "/fx/reconcile", 500, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var logs bytes.Buffer
			handler := Middleware(slog.New(slog.NewJSONHandler(&logs, nil)))(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				SetFallbackLeg(r.Context(), "cache")
				if tc.panicValue {
					panic(pii)
				}
				w.WriteHeader(tc.status)
				w.WriteHeader(201) // The first status must win, as in net/http.
				_, _ = w.Write([]byte(pii))
			}))
			request := httptest.NewRequest("POST", "http://example.test"+tc.path+"?private="+pii, strings.NewReader(pii))
			request.Header.Set(HeaderTraceID, tc.trace)
			request.Header.Set(HeaderRequestID, tc.legacy)
			request.Header.Set(headerCloudTrace, pii)
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, request)
			id := response.Header().Get(HeaderTraceID)
			if !correlationIDPattern.MatchString(id) || response.Header().Get(HeaderRequestID) != id {
				t.Fatalf("invalid correlation headers: %v", response.Header())
			}
			if correlationIDPattern.MatchString(tc.trace) && id != tc.trace {
				t.Fatal("client trace lost")
			}
			if response.Code != tc.status {
				t.Fatalf("status = %d, want %d", response.Code, tc.status)
			}
			if strings.Contains(logs.String(), pii) {
				t.Fatal("private data reached logs")
			}
			count := 0
			for _, line := range strings.Split(strings.TrimSpace(logs.String()), "\n") {
				var event map[string]any
				if err := json.Unmarshal([]byte(line), &event); err != nil {
					t.Fatal(err)
				}
				if event["signal"] != "request_completed" {
					continue
				}
				count++
				if event["trace_id"] != id || event["status"] != float64(tc.status) || event["fallback_leg"] != "cache" {
					t.Fatalf("wrong completion: %v", event)
				}
				if duration, ok := event["duration_ms"].(float64); !ok || duration < 0 {
					t.Fatal("missing duration_ms")
				}
				route := tc.path
				if strings.Contains(route, pii) {
					route = "unknown"
				}
				if event["route"] != route {
					t.Fatalf("route = %v", event["route"])
				}
			}
			if count != 1 {
				t.Fatalf("completion count = %d", count)
			}
		})
	}
}

func TestCloudTraceContextWithoutSpanIDAndWriteBeforeWriteHeader(t *testing.T) {
	const validTrace = "0123456789abcdef0123456789abcdef"
	for _, tc := range []struct {
		name   string
		header string
		want   string
	}{
		{"with span and options", validTrace + "/123456;o=1", validTrace},
		{"without span id", validTrace + ";o=1", validTrace},
		{"bare 32-hex", validTrace, validTrace},
		{"invalid trace", "not-a-valid-trace;o=1", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var logs bytes.Buffer
			handler := Middleware(slog.New(slog.NewJSONHandler(&logs, nil)))(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_, _ = w.Write([]byte("ok"))
				w.WriteHeader(http.StatusTeapot)
			}))
			req := httptest.NewRequest(http.MethodGet, "http://example.test/health", nil)
			req.Header.Set(headerCloudTrace, tc.header)
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)

			var event map[string]any
			if err := json.Unmarshal([]byte(strings.TrimSpace(logs.String())), &event); err != nil {
				t.Fatalf("unmarshal log: %v", err)
			}
			gotTrace, _ := event["logging.googleapis.com/trace"].(string)
			if gotTrace != tc.want {
				t.Fatalf("trace = %q, want %q", gotTrace, tc.want)
			}
			if event["status"] != float64(http.StatusOK) {
				t.Fatalf("status = %v, want 200 after Write-before-WriteHeader", event["status"])
			}
		})
	}
}

func TestMiddlewareTrimsCorrelationAndCloudTraceWhitespace(t *testing.T) {
	const validTrace = "0123456789abcdef0123456789abcdef"
	var logs bytes.Buffer
	handler := Middleware(slog.New(slog.NewJSONHandler(&logs, nil)))(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	req := httptest.NewRequest(http.MethodGet, "http://example.test/health", nil)
	req.Header.Set(HeaderRequestID, "  req-trimmed-42  ")
	req.Header.Set(headerCloudTrace, "  "+validTrace+"/987;o=1  ")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	if got := rec.Header().Get(HeaderRequestID); got != "req-trimmed-42" {
		t.Fatalf("X-Request-Id = %q, want %q", got, "req-trimmed-42")
	}
	if got := rec.Header().Get(HeaderTraceID); got != "req-trimmed-42" {
		t.Fatalf("X-Resplit-Trace-Id = %q, want %q", got, "req-trimmed-42")
	}

	var event map[string]any
	if err := json.Unmarshal([]byte(strings.TrimSpace(logs.String())), &event); err != nil {
		t.Fatalf("unmarshal log: %v", err)
	}
	if got, _ := event["logging.googleapis.com/trace"].(string); got != validTrace {
		t.Fatalf("trace = %q, want %q", got, validTrace)
	}
}
