// Package lemma is the Go tracing client for Lemma.
//
// One agent execution is one trace. Start it, start a live handle around each
// model call, tool call, and step, and end the trace once when the execution
// finishes. End sends the complete trace in a single request.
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
	"encoding/json"
	"errors"
	"fmt"
	"io"
	mathrand "math/rand"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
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

	releaseMaxLength    = 200
	errorBodyLimitBytes = 64 << 10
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
	// UserAgent overrides the User-Agent header, for a library built on this
	// client. Defaults to "uselemma-tracing-go/<Version>".
	UserAgent string
	// HTTPClient sends every request. Defaults to a client with no settings.
	// Each request carries its own 10s timeout either way.
	HTTPClient *http.Client
}

// Client builds traces and sends them to Lemma. It is immutable after
// [NewClient] and safe for concurrent use. Create one per process.
type Client struct {
	apiKey     string
	projectID  string
	baseURL    string
	release    string
	userAgent  string
	httpClient *http.Client

	// Replaced in tests for deterministic payloads and fast retries.
	now    func() time.Time
	newID  func() string
	sleep  func(time.Duration)
	jitter func() float64
}

// NewClient returns a client, or an error when the API key or project ID is
// missing from both cfg and the environment.
func NewClient(cfg Config) (*Client, error) {
	apiKey := strings.TrimSpace(firstNonEmpty(cfg.APIKey, os.Getenv("LEMMA_API_KEY")))
	if apiKey == "" {
		return nil, errors.New("lemma: missing LEMMA_API_KEY")
	}
	projectID := strings.TrimSpace(firstNonEmpty(cfg.ProjectID, os.Getenv("LEMMA_PROJECT_ID")))
	if projectID == "" {
		return nil, errors.New("lemma: missing LEMMA_PROJECT_ID")
	}
	baseURL := firstNonEmpty(cfg.BaseURL, strings.TrimSpace(os.Getenv("LEMMA_BASE_URL")), DefaultBaseURL)
	httpClient := cfg.HTTPClient
	if httpClient == nil {
		httpClient = &http.Client{}
	}
	return &Client{
		apiKey:     apiKey,
		projectID:  projectID,
		baseURL:    strings.TrimRight(baseURL, "/"),
		release:    normalizeRelease(firstNonEmpty(cfg.Release, os.Getenv("LEMMA_RELEASE"))),
		userAgent:  firstNonEmpty(cfg.UserAgent, defaultUserAgent),
		httpClient: httpClient,
		now:        time.Now,
		newID:      newUUID,
		sleep:      time.Sleep,
		jitter:     mathrand.Float64,
	}, nil
}

// StartTrace starts one trace for one agent execution and returns a context
// that carries it, so nested code can attach children with [StartSpan],
// [StartGeneration], and [StartTool]. The trace is sent when [Trace.End] is
// called. A nil client returns ctx and a nil trace.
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

func normalizeRelease(value string) string {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" || len([]rune(trimmed)) > releaseMaxLength || strings.ContainsAny(trimmed, "\n\t\r") {
		return ""
	}
	return trimmed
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

// IngestError is the error Lemma's ingest answered with: a non-2xx status.
// [Trace.End] wraps it, so find it with [errors.As]. A network error or a
// timeout is returned unchanged instead.
type IngestError struct {
	// Status is the HTTP status ingest answered with.
	Status int
	// Retryable reports whether resending the same trace can succeed: a 408,
	// a 429, or a 5xx.
	Retryable bool
	// Body is the response body, often JSON with a "detail" naming the
	// problem. At most 64 KiB is kept.
	Body string
}

func (e *IngestError) Error() string {
	message := fmt.Sprintf("ingest returned %d", e.Status)
	hint := ingestFailureHint(e.Status, e.Body)
	if hint != "" {
		message += " (" + hint + ")"
	}
	if summary := ingestResponseSummary(e.Body); summary != "" && !repeats(hint, summary) {
		message += ": " + summary
	}
	return message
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

// projectNotFoundDetail is the detail ingest returns for a project this API
// key can't use.
const projectNotFoundDetail = "Project not found"

// ingestBodySnippetRunes is how much of ingest's answer, detail or body, an
// error repeats.
const ingestBodySnippetRunes = 200

// ingestFailureHint names the likely fix. Ingest answers every rejection with
// a JSON detail, so the body tells a wrong project ID ("Project not found")
// from a base URL that reached some other server or path. A 403 has several
// narrow causes, so it gets no hint and its detail speaks for it.
func ingestFailureHint(status int, body string) string {
	switch status {
	case http.StatusBadRequest:
		// A 400 is never retried, so the error carries the detail ingest
		// returns naming what it rejected.
		if detail := responseDetail(body); detail != "" {
			return detail
		}
		return "ingest rejected the payload as invalid"
	case http.StatusUnauthorized:
		return "check LEMMA_API_KEY"
	case http.StatusPaymentRequired:
		return "the organization has no active subscription"
	case http.StatusNotFound:
		if responseDetail(body) == projectNotFoundDetail {
			return "check LEMMA_PROJECT_ID, and that the API key can access that project"
		}
		return "base URL likely wrong: the response isn't from Lemma's ingest API"
	case http.StatusTooManyRequests:
		return "ingest rate limit exceeded; lower the trace rate if it persists"
	}
	return ""
}

// ingestResponseSummary is what ingest said: its detail, or the start of a
// body that isn't ingest's JSON, such as another server's error page.
func ingestResponseSummary(body string) string {
	if detail := responseDetail(body); detail != "" {
		return detail
	}
	return clip(body)
}

// clip makes text one line cut at ingestBodySnippetRunes runes: a server that
// isn't ingest controls this text, so it never floods an error.
func clip(text string) string {
	line := strings.Join(strings.Fields(text), " ")
	if runes := []rune(line); len(runes) > ingestBodySnippetRunes {
		return string(runes[:ingestBodySnippetRunes]) + "…"
	}
	return line
}

// repeats reports whether hint already says summary, as a 400's or a 429's
// does.
func repeats(hint, summary string) bool {
	return hint != "" && strings.Contains(strings.ToLower(hint), strings.ToLower(summary))
}

func responseDetail(body string) string {
	var parsed struct {
		Detail any `json:"detail"`
	}
	if json.Unmarshal([]byte(body), &parsed) != nil {
		return ""
	}
	detail, _ := parsed.Detail.(string)
	return clip(detail)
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
