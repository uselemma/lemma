package lemma

import (
	"bytes"
	"context"
	"errors"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestDeliveryRetriesThenSucceeds(t *testing.T) {
	fake := newIngest(t, http.StatusServiceUnavailable, http.StatusTooManyRequests)
	client, _ := newTestClient(t, fake)
	var slept []time.Duration
	client.sleep = func(d time.Duration) { slept = append(slept, d) }
	_, trace := client.StartTrace(context.Background(), TraceOptions{Name: "agent"})
	trace.StartTool(SpanOptions{Name: "lookup"}).End(SpanEnd{})
	if err := trace.End(TraceEnd{}); err != nil {
		t.Fatal(err)
	}
	sent := fake.sent()
	if len(sent) != 3 {
		t.Fatalf("got %d requests, want 3", len(sent))
	}
	// Every attempt resends the same bytes, so ingest dedupes by span ID.
	if !bytes.Equal(sent[0].body, sent[1].body) || !bytes.Equal(sent[1].body, sent[2].body) {
		t.Errorf("retries must resend the identical body")
	}
	if len(slept) != 2 || slept[0] != 250*time.Millisecond || slept[1] != 500*time.Millisecond {
		t.Errorf("backoff = %v", slept)
	}
}

func TestDeliveryFailureReturnsAnError(t *testing.T) {
	t.Run("gives up after three attempts", func(t *testing.T) {
		fake := newIngest(t, 503, 503, 503)
		client, _ := newTestClient(t, fake)
		_, trace := client.StartTrace(context.Background(), TraceOptions{ID: "trace-1", Name: "agent"})
		err := trace.End(TraceEnd{})
		if err == nil || !strings.Contains(err.Error(), "dropped trace trace-1 after 3 attempt(s): ingest returned 503") {
			t.Errorf("err = %v", err)
		}
		if len(fake.sent()) != 3 {
			t.Errorf("got %d requests, want 3", len(fake.sent()))
		}
	})
	t.Run("does not retry a rejected key", func(t *testing.T) {
		fake := newIngest(t, http.StatusUnauthorized)
		client, _ := newTestClient(t, fake)
		_, trace := client.StartTrace(context.Background(), TraceOptions{Name: "agent"})
		err := trace.End(TraceEnd{})
		if err == nil || !strings.Contains(err.Error(), "after 1 attempt(s): ingest returned 401 (check LEMMA_API_KEY)") {
			t.Errorf("err = %v", err)
		}
		if len(fake.sent()) != 1 {
			t.Errorf("got %d requests, want 1", len(fake.sent()))
		}
	})
	t.Run("a panicking transport is an error, not a panic", func(t *testing.T) {
		fake := newIngest(t)
		client, _ := newTestClient(t, fake)
		client.httpClient = &http.Client{Transport: roundTripper(func(*http.Request) (*http.Response, error) {
			panic("boom")
		})}
		_, trace := client.StartTrace(context.Background(), TraceOptions{Name: "agent"})
		if err := trace.End(TraceEnd{}); err == nil || !strings.Contains(err.Error(), "panic while sending: boom") {
			t.Errorf("err = %v", err)
		}
	})
}

func TestDeliveryStopsAtTheTenSecondBudget(t *testing.T) {
	fake := newIngest(t, 503, 503, 503)
	client, clock := newTestClient(t, fake)
	// The first retry's wait lands 9.8s into the budget, so the second
	// attempt gets the 200ms left, and the next backoff would cross it.
	client.sleep = func(time.Duration) { clock.advance(9800 * time.Millisecond) }
	_, trace := client.StartTrace(context.Background(), TraceOptions{ID: "trace-1", Name: "agent"})
	err := trace.End(TraceEnd{})
	if err == nil || !strings.Contains(err.Error(), "dropped trace trace-1 after 2 attempt(s) (10s delivery budget reached): ingest returned 503") {
		t.Errorf("err = %v", err)
	}
	if len(fake.sent()) != 2 {
		t.Errorf("got %d requests, want 2: no attempt may start once its backoff reaches the budget", len(fake.sent()))
	}
}

func TestRejectionIsATypedIngestError(t *testing.T) {
	for _, tc := range []struct {
		status    int
		retryable bool
	}{{http.StatusUnauthorized, false}, {http.StatusServiceUnavailable, true}} {
		fake := newIngest(t, tc.status, tc.status, tc.status)
		client, _ := newTestClient(t, fake)
		_, trace := client.StartTrace(context.Background(), TraceOptions{Name: "agent"})
		var rejected *IngestError
		if err := trace.End(TraceEnd{}); !errors.As(err, &rejected) {
			t.Fatalf("%d: errors.As found no *IngestError in %v", tc.status, err)
		}
		if rejected.Status != tc.status || rejected.Retryable != tc.retryable || rejected.Body != `{"error":"nope"}` {
			t.Errorf("%d: got %+v", tc.status, rejected)
		}
	}
}

type roundTripper func(*http.Request) (*http.Response, error)

func (f roundTripper) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestRetryDelay(t *testing.T) {
	for _, tc := range []struct {
		retry      int
		retryAfter time.Duration
		random     float64
		want       time.Duration
	}{
		{1, 0, 0, 250 * time.Millisecond},
		{1, 0, 1, 500 * time.Millisecond},
		{2, 0, 1, time.Second},
		{1, time.Second, 0, time.Second},
		{1, time.Minute, 0, 2 * time.Second},
	} {
		if got := retryDelay(tc.retry, tc.retryAfter, tc.random); got != tc.want {
			t.Errorf("retryDelay(%d, %v, %v) = %v, want %v", tc.retry, tc.retryAfter, tc.random, got, tc.want)
		}
	}
	if parseRetryAfter("2") != 2*time.Second || parseRetryAfter("Wed, 21 Oct 2026 07:28:00 GMT") != 0 {
		t.Errorf("parseRetryAfter")
	}
}

func TestIngestErrorHintsMatchIngestResponses(t *testing.T) {
	for _, tc := range []struct {
		status int
		body   string
		want   string
	}{
		{http.StatusNotFound, `{"detail":"Project not found"}`, "ingest returned 404 (check LEMMA_PROJECT_ID, and that the API key can access that project): Project not found"},
		// Another server, or a Lemma route other than ingest.
		{http.StatusNotFound, `{"detail":"Not found"}`, "ingest returned 404 (base URL likely wrong: the response isn't from Lemma's ingest API): Not found"},
		{http.StatusNotFound, "", "ingest returned 404 (base URL likely wrong: the response isn't from Lemma's ingest API)"},
		{http.StatusPaymentRequired, `{"detail":"Active subscription required"}`, "ingest returned 402 (the organization has no active subscription): Active subscription required"},
		{http.StatusForbidden, `{"detail":"Unknown tenant"}`, "ingest returned 403: Unknown tenant"},
		// A 400's hint already is the detail, so it isn't repeated.
		{http.StatusBadRequest, `{"detail":"span.name is required"}`, "ingest returned 400 (span.name is required)"},
		{http.StatusBadRequest, "", "ingest returned 400 (ingest rejected the payload as invalid)"},
		{http.StatusServiceUnavailable, "", "ingest returned 503"},
		{http.StatusTooManyRequests, `{"detail":"Ingest rate limit exceeded"}`, "ingest returned 429 (ingest rate limit exceeded; lower the trace rate if it persists)"},
		{http.StatusServiceUnavailable, `{"detail":"a\nb ` + strings.Repeat("y", 500) + `"}`, "ingest returned 503: a b " + strings.Repeat("y", ingestBodySnippetRunes-4) + "…"},
	} {
		got := (&IngestError{Status: tc.status, Body: tc.body}).Error()
		if got != tc.want {
			t.Errorf("%d %q:\n got %q\nwant %q", tc.status, tc.body, got, tc.want)
		}
	}
}

func TestIngestErrorShortensABodyThatIsNotIngestJSON(t *testing.T) {
	page := "<html>\n  " + strings.Repeat("x", 500) + "</html>"
	got := (&IngestError{Status: http.StatusBadGateway, Body: page}).Error()
	want := "ingest returned 502: <html> " + strings.Repeat("x", ingestBodySnippetRunes-7) + "…"
	if got != want {
		t.Errorf("got %q\nwant %q", got, want)
	}
}
