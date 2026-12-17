// Package lemma is the Go tracing client for Lemma.
//
// One agent execution is one trace. Start it, start a live handle around each
// model call, tool call, retrieval, embedding, reranker, guardrail, or step,
// and end the trace once when the execution finishes. End sends the complete
// canonical v1 trace in a single request.
//
//	client, err := lemma.NewClient(lemma.Config{})
//	ctx, trace := client.StartTrace(ctx, lemma.TraceOptions{
//		Name:     "support-agent",
//		ThreadID: conversationID,
//		Input:    userMessage,
//	})
//	defer trace.End(lemma.TraceEnd{})
//
// Live handles capture the start time when they are created and the end time
// when End is called. Prefer them to the Record helpers, which describe work
// that already happened.
//
// Every handle is safe for concurrent use, and every method on a nil *Trace
// or *Span is a no-op, so tracing never panics in the caller's request path.
package lemma

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"log/slog"
	mathrand "math/rand"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	// DefaultBaseURL is the Lemma API used when neither Config.BaseURL nor
	// LEMMA_BASE_URL is set.
	DefaultBaseURL = "https://api.uselemma.ai"

	ingestPath = "/traces/ingest"

	// Delivery budget for a send the caller waits on, the same as the
	// TypeScript client's awaited trace.end(): up to three sends of at most 4s
	// each, with a jittered backoff capped at 2s between them, all within 10s.
	// End returns within about 10s when Lemma is unreachable.
	ingestMaxAttempts    = 3
	ingestRequestTimeout = 4 * time.Second
	ingestTotalTimeout   = 10 * time.Second
	ingestRetryBaseDelay = 500 * time.Millisecond
	ingestRetryMaxDelay  = 2 * time.Second

	releaseMaxLength     = 200
	environmentMaxLength = 64
	tagMaxLength         = 64
	tagMaxCount          = 32
	errorBodyLimitBytes  = 64 << 10
)

// Config configures a [Client]. Empty fields fall back to the environment.
type Config struct {
	// APIKey authorizes ingest. Defaults to LEMMA_API_KEY.
	APIKey string
	// ProjectID is the Lemma project UUID. Defaults to LEMMA_PROJECT_ID.
	ProjectID string
	// BaseURL is the Lemma API. Defaults to LEMMA_BASE_URL, then
	// [DefaultBaseURL].
	BaseURL string
	// Release is the deployed app version stamped on every trace, such as the
	// commit SHA. Defaults to LEMMA_RELEASE. Empty, over 200 characters, or
	// containing a newline, tab, or carriage return means unreleased.
	Release string
	// Environment is the deployment environment stamped on every trace (for
	// example "production", "staging", or "dev"). Defaults to
	// LEMMA_ENVIRONMENT. Empty, over 64 characters, or containing a newline,
	// tab, or carriage return is omitted.
	Environment string
	// UserAgent overrides the User-Agent header, for a library built on this
	// client. Defaults to "uselemma-tracing-go/<Version>".
	UserAgent string
	// HTTPClient sends every request. Defaults to a client with no settings.
	// Each request carries its own timeout either way.
	HTTPClient *http.Client
	// BeforeSend inspects or modifies each canonical payload map before
	// delivery. Return nil to drop the trace without sending it.
	BeforeSend BeforeSend
	// MaxPayloadBytes caps the serialized JSON byte size of each trace by
	// replacing the largest non-structural content fields with truncation
	// sentinels. Zero disables payload capping; negative values are rejected.
	MaxPayloadBytes int
	// DeduplicateSpanInputs replaces a child span's input with a deduplication
	// sentinel when it is byte-identical to its parent span's input.
	DeduplicateSpanInputs bool
	// Gzip compresses the POST /traces/ingest request body with gzip and sets
	// Content-Encoding: gzip.
	Gzip bool
	// Logger receives a warning when a trace is dropped: the first drop is
	// logged with its trace ID and cause, and drops in the next 60s are
	// counted and reported with the next warning. Defaults to
	// [slog.Default]. To silence the warnings, pass a logger whose handler
	// discards, such as slog.New(slog.NewTextHandler(io.Discard, nil)).
	Logger *slog.Logger
}

// Client builds traces and sends them to Lemma. Its configuration is immutable
// after [NewClient], and it is safe for concurrent use. Create one per process.
type Client struct {
	apiKey                string
	projectID             string
	baseURL               string
	release               string
	environment           string
	userAgent             string
	httpClient            *http.Client
	beforeSend            BeforeSend
	maxPayloadBytes       int
	deduplicateSpanInputs bool
	gzip                  bool
	logger                *slog.Logger

	droppedTraces droppedTraceWarnings
	sends         pendingSends

	// Replaced in tests for deterministic payloads and fast retries.
	now    func() time.Time
	newID  func() string
	sleep  func(time.Duration)
	jitter func() float64
}

// NewClient returns a client, or an error when the API key or project ID is
// missing from both cfg and the environment, or when MaxPayloadBytes is negative.
func NewClient(cfg Config) (*Client, error) {
	apiKey := firstNonBlank(cfg.APIKey, os.Getenv("LEMMA_API_KEY"))
	if apiKey == "" {
		return nil, errors.New("lemma: missing LEMMA_API_KEY")
	}
	projectID := firstNonBlank(cfg.ProjectID, os.Getenv("LEMMA_PROJECT_ID"))
	if projectID == "" {
		return nil, errors.New("lemma: missing LEMMA_PROJECT_ID")
	}
	if cfg.MaxPayloadBytes < 0 {
		return nil, errors.New("lemma: MaxPayloadBytes must be >= 0")
	}
	baseURL := firstNonBlank(cfg.BaseURL, os.Getenv("LEMMA_BASE_URL"), DefaultBaseURL)
	httpClient := cfg.HTTPClient
	if httpClient == nil {
		httpClient = &http.Client{}
	}
	return &Client{
		apiKey:                apiKey,
		projectID:             projectID,
		baseURL:               strings.TrimRight(baseURL, "/"),
		release:               firstNonEmpty(normalizeRelease(cfg.Release), normalizeRelease(os.Getenv("LEMMA_RELEASE"))),
		environment:           firstNonEmpty(normalizeEnvironment(cfg.Environment), normalizeEnvironment(os.Getenv("LEMMA_ENVIRONMENT"))),
		userAgent:             firstNonBlank(cfg.UserAgent, defaultUserAgent),
		httpClient:            httpClient,
		beforeSend:            cfg.BeforeSend,
		maxPayloadBytes:       cfg.MaxPayloadBytes,
		deduplicateSpanInputs: cfg.DeduplicateSpanInputs,
		gzip:                  cfg.Gzip,
		logger:                cfg.Logger,
		now:                   time.Now,
		newID:                 newUUID,
		sleep:                 time.Sleep,
		jitter:                mathrand.Float64,
	}, nil
}

// StartTrace starts one trace for one agent execution and returns a context
// that carries it, so nested code can attach children with [StartSpan],
// [StartGeneration], [StartTool], [StartRetrieval], [StartEmbedding],
// [StartReranker], and [StartGuardrail]. The trace is sent when [Trace.End] or
// [Trace.EndAsync] is called. A nil client returns ctx and a nil trace.
func (c *Client) StartTrace(ctx context.Context, opts TraceOptions) (context.Context, *Trace) {
	if c == nil {
		return ctx, nil
	}
	trace := newTrace(c, opts)
	return ContextWithTrace(ctx, trace), trace
}

func firstNonEmpty(values ...string) string {
	for _, value := range values {
		if value != "" {
			return value
		}
	}
	return ""
}

func firstNonBlank(values ...string) string {
	for _, value := range values {
		if trimmed := normalizeNonBlank(value); trimmed != "" {
			return trimmed
		}
	}
	return ""
}

func isTrimSpaceRune(r rune) bool {
	return unicode.IsSpace(r) || r == '\uFEFF'
}

func normalizeNonBlank(value string) string {
	return strings.TrimFunc(value, isTrimSpaceRune)
}

func normalizeSingleLine(value string) string {
	trimmed := normalizeNonBlank(value)
	if trimmed == "" || strings.ContainsAny(trimmed, "\n\t\r") {
		return ""
	}
	return trimmed
}

func normalizeRelease(value string) string {
	trimmed := normalizeSingleLine(value)
	if trimmed == "" || utf8.RuneCountInString(trimmed) > releaseMaxLength {
		return ""
	}
	return trimmed
}

func normalizeEnvironment(value string) string {
	trimmed := normalizeSingleLine(value)
	if trimmed == "" || utf8.RuneCountInString(trimmed) > environmentMaxLength {
		return ""
	}
	return trimmed
}

func normalizeTags(values []string) []string {
	if len(values) == 0 {
		return nil
	}
	out := make([]string, 0, min(len(values), tagMaxCount))
	for _, value := range values {
		trimmed := normalizeSingleLine(value)
		if trimmed == "" || utf8.RuneCountInString(trimmed) > tagMaxLength {
			continue
		}
		out = append(out, trimmed)
		if len(out) >= tagMaxCount {
			break
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// newUUID returns a random version 4 UUID.
func newUUID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		// crypto/rand does not fail on supported platforms; stay unique anyway.
		return fmt.Sprintf("lemma-%d-%d", time.Now().UnixNano(), mathrand.Int63())
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}

// deliver sends one serialized trace, retrying failures a resend can fix.
// The body is serialized once, so every attempt carries the same span IDs and
// ingest skips a copy that an earlier attempt already stored. No attempt
// outlives the total budget, and none starts once its backoff would reach it.
func (c *Client) deliver(traceID string, body []byte) error {
	deadline := c.now().Add(ingestTotalTimeout)
	for attempt := 1; ; attempt++ {
		timeout := deadline.Sub(c.now())
		if timeout > ingestRequestTimeout {
			timeout = ingestRequestTimeout
		}
		failure := c.sendOnce(body, timeout)
		if failure == nil {
			return nil
		}
		if !failure.retryable || attempt >= ingestMaxAttempts {
			return fmt.Errorf("lemma: dropped trace %s after %d attempt(s): %w", traceID, attempt, failure.err)
		}
		delay := retryDelay(attempt, failure.retryAfter, c.jitter())
		if !c.now().Add(delay).Before(deadline) {
			// Named, so a shortened last attempt doesn't read as Lemma
			// failing fast.
			return fmt.Errorf("lemma: dropped trace %s after %d attempt(s) (%s delivery budget reached): %w",
				traceID, attempt, ingestTotalTimeout, failure.err)
		}
		c.sleep(delay)
	}
}

type sendFailure struct {
	err        error
	retryable  bool
	retryAfter time.Duration
}

func isRetryableIngestStatus(status int) bool {
	return status == http.StatusRequestTimeout || status == http.StatusTooManyRequests || status >= 500
}

func (c *Client) sendOnce(body []byte, timeout time.Duration) *sendFailure {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+ingestPath, bytes.NewReader(body))
	if err != nil {
		return &sendFailure{err: err}
	}
	request.Header.Set("Content-Type", "application/json")
	if c.gzip {
		request.Header.Set("Content-Encoding", "gzip")
	}
	request.Header.Set("User-Agent", c.userAgent)
	request.Header.Set("Authorization", "Bearer "+c.apiKey)

	response, err := c.httpClient.Do(request)
	if err != nil {
		return &sendFailure{err: err, retryable: true}
	}
	defer response.Body.Close()
	text, _ := io.ReadAll(io.LimitReader(response.Body, errorBodyLimitBytes))
	if response.StatusCode >= 200 && response.StatusCode < 300 {
		return nil
	}
	failure := &IngestError{
		Status:    response.StatusCode,
		Retryable: isRetryableIngestStatus(response.StatusCode),
		Body:      string(text),
	}
	return &sendFailure{
		err:        failure,
		retryable:  failure.Retryable,
		retryAfter: parseRetryAfter(response.Header.Get("Retry-After")),
	}
}

// parseRetryAfter reads the delta-seconds form; an HTTP date falls back to
// backoff.
func parseRetryAfter(value string) time.Duration {
	seconds, err := strconv.ParseFloat(strings.TrimSpace(value), 64)
	if err != nil || seconds < 0 || seconds > 3600 {
		return 0
	}
	return time.Duration(seconds * float64(time.Second))
}

// retryDelay is the wait before retry number retry (1-based): exponential
// backoff with half jitter, raised to the server's Retry-After, capped.
func retryDelay(retry int, retryAfter time.Duration, random float64) time.Duration {
	backoff := ingestRetryBaseDelay << (retry - 1)
	delay := backoff/2 + time.Duration(random*float64(backoff/2))
	if retryAfter > delay {
		delay = retryAfter
	}
	if delay > ingestRetryMaxDelay {
		delay = ingestRetryMaxDelay
	}
	return delay
}
