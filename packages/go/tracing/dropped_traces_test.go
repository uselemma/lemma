package lemma

import (
	"context"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"
)

// warnings is a slog handler that keeps each record's level and message.
type warnings struct {
	mu      sync.Mutex
	records []slog.Record
	// handle, when set, runs instead of recording.
	handle func()
}

func (w *warnings) Enabled(context.Context, slog.Level) bool { return true }
func (w *warnings) WithAttrs([]slog.Attr) slog.Handler       { return w }
func (w *warnings) WithGroup(string) slog.Handler            { return w }
func (w *warnings) Handle(_ context.Context, record slog.Record) error {
	if w.handle != nil {
		w.handle()
		return nil
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	w.records = append(w.records, record)
	return nil
}

func (w *warnings) levels() []slog.Level {
	w.mu.Lock()
	defer w.mu.Unlock()
	levels := make([]slog.Level, 0, len(w.records))
	for _, record := range w.records {
		levels = append(levels, record.Level)
	}
	return levels
}

func (w *warnings) messages() []string {
	w.mu.Lock()
	defer w.mu.Unlock()
	messages := make([]string, 0, len(w.records))
	for _, record := range w.records {
		messages = append(messages, record.Message)
	}
	return messages
}

// dropTrace ends one trace against a fake that rejects its key.
func dropTrace(t *testing.T, client *Client, id string) error {
	t.Helper()
	_, trace := client.StartTrace(context.Background(), TraceOptions{ID: id, Name: "agent"})
	return trace.End(TraceEnd{})
}

func rejectingIngest(t *testing.T, drops int) *ingest {
	t.Helper()
	statuses := make([]int, drops)
	for i := range statuses {
		statuses[i] = http.StatusUnauthorized
	}
	return newIngest(t, statuses...)
}

func TestDroppedTraceWarnsOnceAWindowAndCountsTheRest(t *testing.T) {
	client, clock := newTestClient(t, rejectingIngest(t, 4))
	logged := &warnings{}
	client.logger = slog.New(logged)

	for _, id := range []string{"trace-1", "trace-2", "trace-3"} {
		if err := dropTrace(t, client, id); err == nil {
			t.Fatalf("%s: End returned nil for a rejected key", id)
		}
		clock.advance(time.Second)
	}
	messages := logged.messages()
	if len(messages) != 1 {
		t.Fatalf("got %d warnings inside the window, want 1: %q", len(messages), messages)
	}
	want := "lemma: dropped trace trace-1 after 1 attempt(s): ingest returned 401 (check LEMMA_API_KEY): {\"error\":\"nope\"}. Drops in the next 60s are counted, not logged."
	if messages[0] != want {
		t.Errorf("first warning = %q\nwant %q", messages[0], want)
	}
	if level := logged.levels()[0]; level != slog.LevelWarn {
		t.Errorf("level = %v, want WARN", level)
	}

	clock.advance(droppedTraceWarningWindow)
	if err := dropTrace(t, client, "trace-4"); err == nil {
		t.Fatal("trace-4: End returned nil for a rejected key")
	}
	messages = logged.messages()
	if len(messages) != 2 {
		t.Fatalf("got %d warnings after the window, want 2: %q", len(messages), messages)
	}
	if !strings.Contains(messages[1], "dropped trace trace-4 ") || !strings.Contains(messages[1], ". 2 more dropped since the last warning. Drops in the next 60s") {
		t.Errorf("second warning = %q", messages[1])
	}
}

func TestDeliveredTraceLogsNothing(t *testing.T) {
	// One retried failure, then delivery: nothing was dropped.
	client, _ := newTestClient(t, newIngest(t, http.StatusServiceUnavailable))
	logged := &warnings{}
	client.logger = slog.New(logged)
	if err := dropTrace(t, client, "trace-1"); err != nil {
		t.Fatal(err)
	}
	if messages := logged.messages(); len(messages) != 0 {
		t.Errorf("warnings = %q, want none", messages)
	}
}

func TestOnlyTheEndThatSentReportsTheDrop(t *testing.T) {
	t.Run("a later End of an unbuildable trace reports nothing more", func(t *testing.T) {
		fake := newIngest(t)
		client, clock := newTestClient(t, fake)
		client.beforeSend = func(map[string]any) map[string]any { panic("boom") }
		logged := &warnings{}
		client.logger = slog.New(logged)
		_, trace := client.StartTrace(context.Background(), TraceOptions{ID: "trace-1", Name: "agent"})
		first := trace.End(TraceEnd{})
		clock.advance(2 * droppedTraceWarningWindow)
		second := trace.End(TraceEnd{})
		if first == nil || second == nil || first.Error() != second.Error() {
			t.Fatalf("first = %v, second = %v", first, second)
		}
		messages := logged.messages()
		if len(messages) != 1 || !strings.Contains(messages[0], "dropped trace trace-1 before sending") {
			t.Errorf("warnings = %q, want one for the build failure", messages)
		}
		if len(fake.sent()) != 0 {
			t.Errorf("got %d requests, want 0", len(fake.sent()))
		}
	})
	t.Run("a resend that fails again is another drop", func(t *testing.T) {
		client, clock := newTestClient(t, rejectingIngest(t, 2))
		logged := &warnings{}
		client.logger = slog.New(logged)
		_, trace := client.StartTrace(context.Background(), TraceOptions{ID: "trace-1", Name: "agent"})
		if err := trace.End(TraceEnd{}); err == nil {
			t.Fatal("first End returned nil")
		}
		clock.advance(2 * droppedTraceWarningWindow)
		if err := trace.End(TraceEnd{}); err == nil {
			t.Fatal("second End returned nil")
		}
		if messages := logged.messages(); len(messages) != 2 {
			t.Errorf("got %d warnings, want 2: %q", len(messages), messages)
		}
	})
}

func TestDropWarningUsesTheDefaultLoggerSetAfterNewClient(t *testing.T) {
	client, _ := newTestClient(t, rejectingIngest(t, 1))
	previous := slog.Default()
	t.Cleanup(func() { slog.SetDefault(previous) })
	logged := &warnings{}
	slog.SetDefault(slog.New(logged))
	if err := dropTrace(t, client, "trace-1"); err == nil {
		t.Fatal("End returned nil for a rejected key")
	}
	if messages := logged.messages(); len(messages) != 1 {
		t.Errorf("got %d warnings on the default logger, want 1: %q", len(messages), messages)
	}
}

func TestConfigLoggerReceivesTheWarning(t *testing.T) {
	fake := rejectingIngest(t, 1)
	logged := &warnings{}
	client, err := NewClient(Config{APIKey: "sk_test_key", ProjectID: testProjectID, BaseURL: fake.server.URL, Logger: slog.New(logged)})
	if err != nil {
		t.Fatal(err)
	}
	if err := dropTrace(t, client, "trace-1"); err == nil {
		t.Fatal("End returned nil for a rejected key")
	}
	if messages := logged.messages(); len(messages) != 1 {
		t.Errorf("got %d warnings on Config.Logger, want 1: %q", len(messages), messages)
	}
}

func TestPanickingLoggerNeverPanicsEnd(t *testing.T) {
	client, _ := newTestClient(t, rejectingIngest(t, 1))
	client.logger = slog.New(&warnings{handle: func() { panic("logger boom") }})
	err := dropTrace(t, client, "trace-1")
	if err == nil || !strings.Contains(err.Error(), "ingest returned 401") {
		t.Errorf("err = %v, want the delivery error", err)
	}
}
