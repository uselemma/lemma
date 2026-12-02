package lemma

import (
	"bytes"
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

// The sharpest failure first: a caller that sees End fail and calls it again
// must get a real second send, of the same request.
func TestEndAfterAFailedSendResendsTheSameRequest(t *testing.T) {
	fake := newIngest(t, http.StatusServiceUnavailable, http.StatusServiceUnavailable, http.StatusServiceUnavailable)
	client, _ := newTestClient(t, fake)
	_, trace := client.StartTrace(context.Background(), TraceOptions{Name: "agent"})
	trace.StartTool(SpanOptions{Name: "lookup"}).End(SpanEnd{Output: "found"})
	if err := trace.End(TraceEnd{Output: "first answer"}); err == nil {
		t.Fatal("the first End must report the failed send")
	}
	if err := trace.End(TraceEnd{Output: "a later answer is ignored"}); err != nil {
		t.Fatalf("the resend must succeed, got %v", err)
	}
	sent := fake.sent()
	if len(sent) != 4 {
		t.Fatalf("got %d requests, want 3 failed tries and 1 resend", len(sent))
	}
	if !bytes.Equal(sent[0].body, sent[3].body) {
		t.Errorf("the resend must carry the first End's request byte for byte, so ingest dedupes its span IDs")
	}
	if !bytes.Contains(sent[3].body, []byte(`"output":"first answer"`)) {
		t.Errorf("only the first End's arguments apply")
	}
}

func TestDeliveredTraceIsNeverSentAgain(t *testing.T) {
	fake := newIngest(t)
	client, _ := newTestClient(t, fake)
	_, trace := client.StartTrace(context.Background(), TraceOptions{Name: "agent"})
	for i := 0; i < 3; i++ {
		if err := trace.End(TraceEnd{}); err != nil {
			t.Fatalf("End %d: %v", i+1, err)
		}
	}
	if len(fake.sent()) != 1 {
		t.Errorf("got %d requests, want 1", len(fake.sent()))
	}
}

func TestEndCallsDuringAFailingSendWaitAndShareItsError(t *testing.T) {
	release := make(chan struct{})
	arrived := make(chan struct{}, 4)
	var requests atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if requests.Add(1) == 1 {
			arrived <- struct{}{}
			<-release
		}
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	t.Cleanup(server.Close)
	client, err := NewClient(Config{APIKey: "sk_test_key", ProjectID: testProjectID, BaseURL: server.URL})
	if err != nil {
		t.Fatal(err)
	}
	client.sleep = func(time.Duration) {}
	_, trace := client.StartTrace(context.Background(), TraceOptions{Name: "agent"})

	results := make(chan error, 5)
	go func() { results <- trace.End(TraceEnd{}) }()
	<-arrived // the first send is in flight
	for i := 0; i < 4; i++ {
		go func() { results <- trace.End(TraceEnd{}) }()
	}
	// Let the four reach End while the send is held. One arriving after it
	// finished would resend and change the request count below, so this can
	// only fail, never pass by luck.
	time.Sleep(200 * time.Millisecond)
	close(release)
	var first error
	for i := 0; i < 5; i++ {
		got := <-results
		if got == nil {
			t.Fatal("every End must report the failed send")
		}
		if first == nil {
			first = got
		} else if got != first {
			t.Errorf("End calls sharing a send must return its error: %v vs %v", got, first)
		}
	}
	if got := requests.Load(); got != 3 {
		t.Errorf("got %d requests, want the 3 tries of one send", got)
	}
}

// touchesTrace is an output whose MarshalJSON calls back into the trace, as
// caller code may.
type touchesTrace struct{ trace *Trace }

func (v touchesTrace) MarshalJSON() ([]byte, error) {
	v.trace.SetUserID("user-1")
	return []byte(`"answer"`), nil
}

func TestEndRunsCallerCodeOutsideTheTraceLock(t *testing.T) {
	fake := newIngest(t)
	client, _ := newTestClient(t, fake)
	_, trace := client.StartTrace(context.Background(), TraceOptions{Name: "agent"})
	done := make(chan error, 1)
	go func() { done <- trace.End(TraceEnd{Output: touchesTrace{trace}}) }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("End deadlocked: it ran the output's MarshalJSON while holding the trace lock")
	}
	if got := fake.payload(t).Trace.Output; got != "answer" {
		t.Errorf("output = %v", got)
	}
}

// countsMarshals counts how often End serializes it.
type countsMarshals struct{ calls *atomic.Int32 }

func (v countsMarshals) MarshalJSON() ([]byte, error) {
	v.calls.Add(1)
	return []byte(`"answer"`), nil
}

func TestOnlyTheFirstEndRunsCallerCode(t *testing.T) {
	fake := newIngest(t, http.StatusServiceUnavailable, http.StatusServiceUnavailable, http.StatusServiceUnavailable)
	client, _ := newTestClient(t, fake)
	_, trace := client.StartTrace(context.Background(), TraceOptions{Name: "agent"})
	var calls atomic.Int32
	for i := 0; i < 3; i++ { // a failed send, its resend, then an End on a delivered trace
		_ = trace.End(TraceEnd{Output: countsMarshals{&calls}})
	}
	if got := calls.Load(); got != 1 {
		t.Errorf("the output was serialized %d times; only the first End may run caller code", got)
	}
}

func TestDeliveryTransitions(t *testing.T) {
	legal := []struct {
		state  deliveryState
		event  deliveryEvent
		want   deliveryState
		action endAction
	}{
		{deliveryUnsent, eventEnd, deliverySending, actionSeal},
		{deliveryFailed, eventEnd, deliverySending, actionResend},
		{deliverySending, eventEnd, deliverySending, actionAwait},
		{deliveryDelivered, eventEnd, deliveryDelivered, actionAwait},
		{deliveryDropped, eventEnd, deliveryDropped, actionAwait},
		{deliverySending, eventSent, deliveryDelivered, actionNone},
		{deliverySending, eventFailed, deliveryFailed, actionNone},
		{deliverySending, eventUnbuildable, deliveryDropped, actionNone},
	}
	for _, tc := range legal {
		if got := deliveryTransition(tc.state, tc.event); got.next != tc.want || got.action != tc.action {
			t.Errorf("%s on %s = %+v; want %s, action %d", tc.state, tc.event, got, tc.want, tc.action)
		}
	}
	// A send can only finish while one is in flight, so each terminal and
	// resting state rejects every send outcome.
	for _, state := range []deliveryState{deliveryUnsent, deliveryFailed, deliveryDelivered, deliveryDropped} {
		for _, event := range []deliveryEvent{eventSent, eventFailed, eventUnbuildable} {
			func() {
				defer func() {
					if recover() == nil {
						t.Errorf("%s on %s must panic as illegal", state, event)
					}
				}()
				deliveryTransition(state, event)
			}()
		}
	}
}
