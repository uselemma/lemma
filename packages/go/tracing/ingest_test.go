package lemma

import (
	"bytes"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"
)

const testProjectID = "12345678-1234-1234-1234-123456789012"

type fakeClock struct {
	mu      sync.Mutex
	current time.Time
}

func (c *fakeClock) now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.current
}

func (c *fakeClock) advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.current = c.current.Add(d)
}

type request struct {
	header http.Header
	path   string
	body   []byte
}

// ingest is a fake Lemma API. It answers each request with the next status
// in statuses, then 201.
type ingest struct {
	mu       sync.Mutex
	requests []request
	statuses []int
	server   *httptest.Server
}

func newIngest(t *testing.T, statuses ...int) *ingest {
	t.Helper()
	fake := &ingest{statuses: statuses}
	fake.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		fake.mu.Lock()
		fake.requests = append(fake.requests, request{header: r.Header.Clone(), path: r.URL.Path, body: body})
		status := http.StatusCreated
		if len(fake.statuses) > 0 {
			status, fake.statuses = fake.statuses[0], fake.statuses[1:]
		}
		fake.mu.Unlock()
		w.WriteHeader(status)
		if status != http.StatusCreated {
			io.WriteString(w, `{"error":"nope"}`)
		}
	}))
	t.Cleanup(fake.server.Close)
	return fake
}

func (f *ingest) sent() []request {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]request(nil), f.requests...)
}

// payload decodes the only request the fake received, gunzipping first when
// Content-Encoding: gzip is set.
func (f *ingest) payload(t *testing.T) decodedPayload {
	t.Helper()
	requests := f.sent()
	if len(requests) != 1 {
		t.Fatalf("got %d requests, want 1", len(requests))
	}
	raw := requests[0].body
	if requests[0].header.Get("Content-Encoding") == "gzip" {
		gr, err := gzip.NewReader(bytes.NewReader(raw))
		if err != nil {
			t.Fatalf("gzip reader: %v", err)
		}
		defer gr.Close()
		raw, err = io.ReadAll(gr)
		if err != nil {
			t.Fatalf("gunzip: %v", err)
		}
	}
	var payload decodedPayload
	decoder := json.NewDecoder(bytes.NewReader(raw))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&payload); err != nil {
		t.Fatalf("decode payload: %v\n%s", err, raw)
	}
	return payload
}

// newTestClient returns a client wired to a fake API, a manual clock, and
// sequential IDs, so payloads are deterministic and retries do not sleep.
func newTestClient(t *testing.T, fake *ingest) (*Client, *fakeClock) {
	t.Helper()
	client, err := NewClient(Config{
		APIKey:    "sk_test_key",
		ProjectID: testProjectID,
		BaseURL:   fake.server.URL + "/",
		Release:   "1.8.3",
	})
	if err != nil {
		t.Fatal(err)
	}
	clock := &fakeClock{current: time.Date(2026, 7, 13, 20, 0, 0, 0, time.UTC)}
	var mu sync.Mutex
	next := 0
	client.now = clock.now
	client.newID = func() string {
		mu.Lock()
		defer mu.Unlock()
		next++
		return fmt.Sprintf("00000000-0000-4000-8000-%012d", next)
	}
	client.sleep = func(time.Duration) {}
	client.jitter = func() float64 { return 0 }
	return client, clock
}
