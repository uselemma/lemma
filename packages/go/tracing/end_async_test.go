package lemma

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"testing"
	"time"
)

// gate holds every request to the fake API until release is called.
type gate struct {
	arrived chan struct{}
	open    chan struct{}
}

// holdRequests makes client's sends block before they reach the fake API.
func holdRequests(client *Client) *gate {
	held := &gate{arrived: make(chan struct{}, 16), open: make(chan struct{})}
	client.httpClient = &http.Client{Transport: roundTripper(func(r *http.Request) (*http.Response, error) {
		held.arrived <- struct{}{}
		<-held.open
		return http.DefaultTransport.RoundTrip(r)
	})}
	return held
}

func (g *gate) release() { close(g.open) }

// waitFor fails the test when signal doesn't arrive.
func waitFor(t *testing.T, signal <-chan struct{}, what string) {
	t.Helper()
	select {
	case <-signal:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for %s", what)
	}
}

func flush(t *testing.T, client *Client) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := client.Flush(ctx); err != nil {
		t.Fatalf("Flush = %v", err)
	}
}

func TestEndAsyncReturnsBeforeDeliveryAndFlushWaitsForIt(t *testing.T) {
	fake := newIngest(t)
	client, _ := newTestClient(t, fake)
	held := holdRequests(client)
	_, trace := client.StartTrace(context.Background(), TraceOptions{Name: "agent"})

	// EndAsync returns while the request is still held.
	trace.EndAsync(TraceEnd{Output: "done"})
	waitFor(t, held.arrived, "the send to start")
	if len(fake.sent()) != 0 {
		t.Fatalf("the fake received a request the transport still holds")
	}

	// A Flush whose context ends first returns that error and leaves the
	// send running.
	expired, cancel := context.WithCancel(context.Background())
	cancel()
	if err := client.Flush(expired); !errors.Is(err, context.Canceled) {
		t.Errorf("Flush with a done context = %v, want context.Canceled", err)
	}

	flushed := make(chan struct{})
	go func() {
		defer close(flushed)
		client.Flush(context.Background())
	}()
	select {
	case <-flushed:
		t.Fatal("Flush returned while the send was still in flight")
	case <-time.After(50 * time.Millisecond):
	}
	held.release()
	waitFor(t, flushed, "Flush to return")
	if output := fake.payload(t).Trace.Output; output != "done" {
		t.Errorf("output = %v, want done", output)
	}
}

func TestFlushWithNothingInFlightReturnsAtOnce(t *testing.T) {
	client, _ := newTestClient(t, newIngest(t))
	if err := client.Flush(context.Background()); err != nil {
		t.Errorf("Flush = %v, want nil", err)
	}
	// A blocking End leaves nothing in flight behind it.
	_, trace := client.StartTrace(context.Background(), TraceOptions{Name: "agent"})
	if err := trace.End(TraceEnd{}); err != nil {
		t.Fatal(err)
	}
	if err := client.Flush(context.Background()); err != nil {
		t.Errorf("Flush after End = %v, want nil", err)
	}
}

func TestEndAsyncSealsTheTraceBeforeItReturns(t *testing.T) {
	fake := newIngest(t)
	client, _ := newTestClient(t, fake)
	held := holdRequests(client)
	_, trace := client.StartTrace(context.Background(), TraceOptions{Name: "agent"})
	output := map[string]any{"answer": "first"}

	trace.EndAsync(TraceEnd{Output: output})
	// Neither a later change to the output nor a later span is in the trace.
	output["answer"] = "changed"
	trace.StartTool(SpanOptions{Name: "late"}).End(SpanEnd{})
	held.release()
	flush(t, client)

	payload := fake.payload(t).Trace
	if got, ok := payload.Output.(map[string]any); !ok || got["answer"] != "first" {
		t.Errorf("output = %v, want the value passed to EndAsync", payload.Output)
	}
	if len(payload.Spans) != 0 {
		t.Errorf("got %d spans, want none: a span started after EndAsync is dropped", len(payload.Spans))
	}
}

func TestEndAsyncFailureIsLoggedNotReturned(t *testing.T) {
	t.Run("a rejected send warns once delivery gives up", func(t *testing.T) {
		client, _ := newTestClient(t, rejectingIngest(t, 1))
		logged := &warnings{}
		client.logger = slog.New(logged)
		_, trace := client.StartTrace(context.Background(), TraceOptions{ID: "trace-1", Name: "agent"})
		trace.EndAsync(TraceEnd{})
		flush(t, client)
		messages := logged.messages()
		if len(messages) != 1 || !strings.Contains(messages[0], "dropped trace trace-1 after 1 attempt(s): ingest returned 401") {
			t.Errorf("warnings = %q, want one for the rejected send", messages)
		}
	})
	t.Run("a trace that can't be built warns before EndAsync returns", func(t *testing.T) {
		fake := newIngest(t)
		client, _ := newTestClient(t, fake)
		client.beforeSend = func(map[string]any) map[string]any { panic("boom") }
		logged := &warnings{}
		client.logger = slog.New(logged)
		_, trace := client.StartTrace(context.Background(), TraceOptions{ID: "trace-1", Name: "agent"})
		trace.EndAsync(TraceEnd{})
		messages := logged.messages()
		if len(messages) != 1 || !strings.Contains(messages[0], "dropped trace trace-1 before sending") {
			t.Errorf("warnings = %q, want one for the build failure", messages)
		}
		flush(t, client)
		if len(fake.sent()) != 0 {
			t.Errorf("got %d requests, want 0", len(fake.sent()))
		}
	})
}

func TestEndAsyncSharesEndsRulesForRepeatedCalls(t *testing.T) {
	t.Run("a second EndAsync during the send does nothing", func(t *testing.T) {
		fake := newIngest(t)
		client, _ := newTestClient(t, fake)
		held := holdRequests(client)
		_, trace := client.StartTrace(context.Background(), TraceOptions{Name: "agent"})
		trace.EndAsync(TraceEnd{Output: "first"})
		waitFor(t, held.arrived, "the send to start")
		trace.EndAsync(TraceEnd{Output: "second"})
		held.release()
		flush(t, client)
		if output := fake.payload(t).Trace.Output; output != "first" {
			t.Errorf("output = %v, want first", output)
		}
	})
	t.Run("an End during the send waits for its result", func(t *testing.T) {
		fake := newIngest(t)
		client, _ := newTestClient(t, fake)
		held := holdRequests(client)
		_, trace := client.StartTrace(context.Background(), TraceOptions{Name: "agent"})
		trace.EndAsync(TraceEnd{})
		waitFor(t, held.arrived, "the send to start")
		ended := make(chan error, 1)
		go func() { ended <- trace.End(TraceEnd{}) }()
		select {
		case err := <-ended:
			t.Fatalf("End returned %v while the send was still in flight", err)
		case <-time.After(50 * time.Millisecond):
		}
		held.release()
		select {
		case err := <-ended:
			if err != nil {
				t.Errorf("End = %v, want the send's nil result", err)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for End")
		}
		if len(fake.sent()) != 1 {
			t.Errorf("got %d requests, want 1", len(fake.sent()))
		}
	})
	t.Run("an EndAsync after a failed send resends the trace", func(t *testing.T) {
		fake := rejectingIngest(t, 1)
		client, _ := newTestClient(t, fake)
		client.logger = slog.New(&warnings{})
		_, trace := client.StartTrace(context.Background(), TraceOptions{Name: "agent"})
		if err := trace.End(TraceEnd{}); err == nil {
			t.Fatal("End returned nil for a rejected key")
		}
		trace.EndAsync(TraceEnd{})
		flush(t, client)
		if len(fake.sent()) != 2 {
			t.Fatalf("got %d requests, want 2", len(fake.sent()))
		}
		if err := trace.End(TraceEnd{}); err != nil {
			t.Errorf("End after the resend was delivered = %v, want nil", err)
		}
	})
}

func TestFlushWaitsForABlockingEndInAnotherGoroutine(t *testing.T) {
	fake := newIngest(t)
	client, _ := newTestClient(t, fake)
	held := holdRequests(client)
	_, trace := client.StartTrace(context.Background(), TraceOptions{Name: "agent"})
	go trace.End(TraceEnd{})
	waitFor(t, held.arrived, "the send to start")

	flushed := make(chan struct{})
	go func() {
		defer close(flushed)
		client.Flush(context.Background())
	}()
	select {
	case <-flushed:
		t.Fatal("Flush returned while End was still sending")
	case <-time.After(50 * time.Millisecond):
	}
	held.release()
	waitFor(t, flushed, "Flush to return")
	if len(fake.sent()) != 1 {
		t.Errorf("got %d requests, want 1", len(fake.sent()))
	}
}

func TestEndThatPanicsInternallyLeavesTheTraceDroppedNotSending(t *testing.T) {
	fake := newIngest(t)
	client, _ := newTestClient(t, fake)
	logged := &warnings{}
	client.logger = slog.New(logged)
	_, trace := client.StartTrace(context.Background(), TraceOptions{ID: "trace-1", Name: "agent"})
	// The clock breaks once, where End reads the trace's end time.
	now, broken := client.now, false
	client.now = func() time.Time {
		if !broken {
			broken = true
			panic("clock broke")
		}
		return now()
	}
	first := trace.End(TraceEnd{})
	if first == nil || !strings.Contains(first.Error(), "dropped trace trace-1: clock broke") {
		t.Fatalf("first End = %v", first)
	}

	// The failed attempt is finished, so a later End returns its error
	// instead of waiting forever on a send that never started.
	second := make(chan error, 1)
	go func() { second <- trace.End(TraceEnd{}) }()
	select {
	case err := <-second:
		if err == nil || err.Error() != first.Error() {
			t.Errorf("second End = %v, want %v", err, first)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("a later End blocked on an attempt that was never finished")
	}
	flush(t, client)
	if len(fake.sent()) != 0 {
		t.Errorf("got %d requests, want 0", len(fake.sent()))
	}
	if messages := logged.messages(); len(messages) != 1 {
		t.Errorf("got %d warnings, want 1: %q", len(messages), messages)
	}
}

func TestFlushKeepsWaitingWhenASendBeginsAsTheLastOneEnds(t *testing.T) {
	var sends pendingSends
	done := sends.begin()
	waited := make(chan error, 1)
	go func() { waited <- sends.wait(context.Background()) }()

	// One send ends and the next begins before the waiter runs again: the
	// count is back at one, on a new idle channel.
	sends.mu.Lock()
	close(sends.idle)
	sends.idle = make(chan struct{})
	sends.mu.Unlock()
	select {
	case err := <-waited:
		t.Fatalf("wait returned %v with a send still in flight", err)
	case <-time.After(50 * time.Millisecond):
	}

	done()
	select {
	case err := <-waited:
		if err != nil {
			t.Errorf("wait = %v, want nil", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("wait did not return once nothing was in flight")
	}
}

func TestEndReturnsAnErrorWhenTheDeliveryStateIsBroken(t *testing.T) {
	fake := newIngest(t)
	client, _ := newTestClient(t, fake)
	logged := &warnings{}
	client.logger = slog.New(logged)
	_, trace := client.StartTrace(context.Background(), TraceOptions{ID: "trace-1", Name: "agent"})
	// No End can reach this state; it stands for a bug in this package.
	trace.delivery = deliveryState(99)

	ended := make(chan error, 1)
	go func() { ended <- trace.End(TraceEnd{}) }()
	select {
	case err := <-ended:
		if err == nil || !strings.Contains(err.Error(), "dropped trace trace-1: lemma: illegal delivery transition") {
			t.Errorf("End = %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("End blocked instead of returning the error")
	}
	trace.EndAsync(TraceEnd{})
	flush(t, client)
	if len(fake.sent()) != 0 {
		t.Errorf("got %d requests, want 0", len(fake.sent()))
	}
	if messages := logged.messages(); len(messages) != 1 {
		t.Errorf("got %d warnings, want 1 in the window: %q", len(messages), messages)
	}
}
