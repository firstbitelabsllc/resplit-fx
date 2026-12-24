// Package httpx provides small, dependency-light net/http helpers shared across
// the GCP Cloud Run services: a JSON response writer, request-id middleware,
// slog JSON logging enriched with Cloud Trace context, and panic recovery.
package httpx

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"net/http"
	"os"
	"regexp"
	"strings"
	"time"
)

// HeaderRequestID is the canonical request-id header echoed back to callers.
const HeaderRequestID = "X-Request-Id"
const HeaderTraceID = "X-Resplit-Trace-Id"

// Match the Worker and existing native UUID/fxtrace IDs, bounded to 96 ASCII
// characters. Never copy malformed client IDs into response headers or logs.
var correlationIDPattern = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,96}$`)
var cloudTracePattern = regexp.MustCompile(`^[a-fA-F0-9]{32}$`)

func requestID(r *http.Request) string {
	for _, header := range []string{HeaderTraceID, HeaderRequestID} {
		if value := strings.TrimSpace(r.Header.Get(header)); correlationIDPattern.MatchString(value) {
			return value
		}
	}
	return newRequestID()
}

type requestOutcome struct{ leg string }

// SetFallbackLeg records a closed serving leg on the handler's request context.
// Call it on the request goroutine, after admission and before writing a reply.
func SetFallbackLeg(ctx context.Context, leg string) {
	switch leg {
	case "none", "cache", "recovery":
	default:
		return
	}
	if outcome, ok := ctx.Value(ctxKeyOutcome).(*requestOutcome); ok {
		outcome.leg = leg
	}
}

func requestRoute(path string) string {
	switch path {
	case "/health", "/fx/reconcile", "/fx/cross":
		return path
	default:
		return "unknown"
	}
}

// headerCloudTrace carries the Cloud Run / Cloud Trace propagation value:
//
//	TRACE_ID/SPAN_ID;o=TRACEFLAG
//
// We extract TRACE_ID to correlate slog records with Cloud Trace.
const headerCloudTrace = "X-Cloud-Trace-Context"

type ctxKey int

const (
	ctxKeyRequestID ctxKey = iota
	ctxKeyLogger
	ctxKeyOutcome
)

// NewLogger builds a slog JSON logger writing to stdout, suitable for Cloud
// Logging (it parses structured JSON on stdout automatically).
func NewLogger(level slog.Level) *slog.Logger {
	handler := slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{
		Level: level,
		ReplaceAttr: func(_ []string, a slog.Attr) slog.Attr {
			// Map slog's "msg"/"level"/"time" onto Cloud Logging's preferred keys.
			switch a.Key {
			case slog.MessageKey:
				a.Key = "message"
			case slog.LevelKey:
				a.Key = "severity"
				a.Value = slog.StringValue(cloudSeverity(a.Value.Any()))
			case slog.TimeKey:
				a.Key = "timestamp"
			}
			return a
		},
	})
	return slog.New(handler)
}

func cloudSeverity(v any) string {
	lvl, ok := v.(slog.Level)
	if !ok {
		return "DEFAULT"
	}
	switch {
	case lvl >= slog.LevelError:
		return "ERROR"
	case lvl >= slog.LevelWarn:
		return "WARNING"
	case lvl >= slog.LevelInfo:
		return "INFO"
	default:
		return "DEBUG"
	}
}

// LoggerFrom returns the per-request logger, falling back to slog.Default.
func LoggerFrom(ctx context.Context) *slog.Logger {
	if l, ok := ctx.Value(ctxKeyLogger).(*slog.Logger); ok {
		return l
	}
	return slog.Default()
}

// Middleware composes request-id assignment, trace-aware logging, and panic
// recovery around an http.Handler. base is the root logger (from NewLogger).
func Middleware(base *slog.Logger) func(http.Handler) http.Handler {
	if base == nil {
		base = slog.Default()
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			start := time.Now()

			reqID := requestID(r)
			w.Header().Set(HeaderRequestID, reqID)
			w.Header().Set(HeaderTraceID, reqID)

			log := base.With(
				slog.String("request_id", reqID),
				slog.String("trace_id", reqID),
				slog.String("route", requestRoute(r.URL.Path)),
			)
			if trace := traceID(r); trace != "" {
				// "logging.googleapis.com/trace" links the record in Cloud Trace.
				log = log.With(slog.String("logging.googleapis.com/trace", trace))
			}

			outcome := &requestOutcome{leg: "none"}
			ctx := context.WithValue(r.Context(), ctxKeyOutcome, outcome)
			ctx = context.WithValue(ctx, ctxKeyRequestID, reqID)
			ctx = context.WithValue(ctx, ctxKeyLogger, log)
			r = r.WithContext(ctx)

			sw := &statusWriter{ResponseWriter: w, status: http.StatusOK}

			defer func() {
				if rec := recover(); rec != nil {
					log.Error("panic recovered",
						slog.String("error_class", "HandlerPanic"),
						slog.String("error_code", "HANDLER_PANIC"),
					)
					if !sw.wrote {
						WriteError(sw, http.StatusInternalServerError, "internal error")
					}
				}
				log.Info("request completed",
					slog.Int("status", sw.status),
					slog.String("signal", "request_completed"),
					slog.Float64("duration_ms", float64(time.Since(start).Microseconds())/1000),
					slog.String("fallback_leg", outcome.leg),
				)
			}()

			next.ServeHTTP(sw, r)
		})
	}
}

// traceID extracts the Cloud Trace id (the portion before '/' or ';') from the
// X-Cloud-Trace-Context header.
func traceID(r *http.Request) string {
	raw := strings.TrimSpace(r.Header.Get(headerCloudTrace))
	for i := 0; i < len(raw); i++ {
		if raw[i] == '/' || raw[i] == ';' {
			raw = strings.TrimSpace(raw[:i])
			break
		}
	}
	if cloudTracePattern.MatchString(raw) {
		return raw
	}
	return ""
}

func newRequestID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		// crypto/rand failure is unexpected; fall back to a timestamp token.
		return "req-" + time.Now().UTC().Format("20060102T150405.000000000")
	}
	return hex.EncodeToString(b[:])
}

// statusWriter records the response status code and whether a body was written.
type statusWriter struct {
	http.ResponseWriter
	status int
	wrote  bool
}

func (w *statusWriter) WriteHeader(code int) {
	if w.wrote {
		return
	}
	w.status = code
	w.wrote = true
	w.ResponseWriter.WriteHeader(code)
}

func (w *statusWriter) Write(b []byte) (int, error) {
	w.wrote = true
	return w.ResponseWriter.Write(b)
}

// WriteJSON serializes v as JSON with the given status code. On marshal failure
// it emits a 500 with a generic error body.
func WriteJSON(w http.ResponseWriter, status int, v any) {
	body, err := json.Marshal(v)
	if err != nil {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"error":"failed to encode response"}`))
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

// WriteError writes a {"error": msg} JSON body with the given status code.
func WriteError(w http.ResponseWriter, status int, msg string) {
	WriteJSON(w, status, map[string]string{"error": msg})
}
