package lemma

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

// The sharpest failure first: ingest drops a whole trace when one span is
// over 5 MiB and still answers 201, so an uncapped prompt loses the trace
// without an error.
func TestHugeGenerationInputIsCappedBelowTheSpanLimit(t *testing.T) {
	fake := newIngest(t)
	client, _ := newTestClient(t, fake)
	_, trace := client.StartTrace(context.Background(), TraceOptions{Name: "agent", Input: "summarize"})
	document := strings.Repeat("a", 6<<20)
	trace.StartGeneration(SpanOptions{
		Name:  "summarize",
		Input: []map[string]any{{"role": "user", "content": document}},
	}).End(SpanEnd{Output: "done"})
	if err := trace.End(TraceEnd{}); err != nil {
		t.Fatal(err)
	}

	body := fake.sent()[0].body
	if len(body) > 1<<20 {
		t.Fatalf("body is %d bytes; the cap should keep it far below ingest's 5 MiB span limit", len(body))
	}
	span := fake.payload(t).span(t, "summarize")
	want := strings.Repeat("a", traceStringMaxLength) + "…[truncated 6225920 chars]"
	content := span.Input.([]any)[0].(map[string]any)["content"]
	if content != want {
		t.Errorf("input content was not capped as expected (got %d bytes)", len(content.(string)))
	}
	// The flattened message attribute carries the same capped text.
	if got := span.Attributes["llm.input_messages.0.message.content"]; got != want {
		t.Errorf("flattened content was not capped")
	}
}

func TestErrorsAndJSONAttributesAreCapped(t *testing.T) {
	fake := newIngest(t)
	client, _ := newTestClient(t, fake)
	_, trace := client.StartTrace(context.Background(), TraceOptions{Name: "agent"})
	long := strings.Repeat("z", traceStringMaxLength+3)
	tools := make([]any, 0, 10000)
	for i := 0; i < 10000; i++ { // about 70 KB of JSON text
		tools = append(tools, "tool")
	}
	trace.StartGeneration(SpanOptions{Name: "call", LLMTools: tools}).End(SpanEnd{Error: errors.New(long)})
	if err := trace.End(TraceEnd{}); err != nil {
		t.Fatal(err)
	}
	span := fake.payload(t).span(t, "call")
	if !strings.HasSuffix(span.Error, "…[truncated 3 chars]") {
		t.Errorf("a long error message must be capped")
	}
	// An object attribute is sent as JSON text, which is capped as one string.
	if text, _ := span.Attributes["llm.tools"].(string); !strings.Contains(text, "…[truncated ") {
		t.Errorf("a long JSON-text attribute must be capped")
	}
}

func TestCapStringCountsCodePoints(t *testing.T) {
	atLimit := strings.Repeat("é", traceStringMaxLength)
	if got, changed := capString(atLimit); changed || got != atLimit {
		t.Errorf("a string of exactly the limit must be sent whole")
	}
	got, changed := capString(atLimit + "日本")
	if !changed || got != atLimit+"…[truncated 2 chars]" {
		t.Errorf("capString cut a multi-byte string at the wrong place: changed=%v, suffix=%q", changed, got[len(got)-24:])
	}
}

func TestCapStringsLeavesShortDocumentsAndNumbersAlone(t *testing.T) {
	short := []byte(`{"b":1,"a":"x"}`)
	if got, err := capStrings(short); err != nil || string(got) != string(short) {
		t.Errorf("a short document must be returned byte for byte, got %s (%v)", got, err)
	}
	// Long, but with no long string: returned unchanged, key order kept.
	padded := `{"z":9007199254740993,"pad":[` + strings.Repeat(`"x",`, traceStringMaxLength/4) + `"x"]}`
	if got, err := capStrings([]byte(padded)); err != nil || string(got) != padded {
		t.Errorf("a long document with no long string must be returned unchanged (%v)", err)
	}
	// Cut: numbers stay exact through the decode and re-encode.
	long := `{"n":9007199254740993,"s":"` + strings.Repeat("y", traceStringMaxLength+5) + `"}`
	got, err := capStrings([]byte(long))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(got), `"n":9007199254740993`) || !strings.Contains(string(got), "…[truncated 5 chars]") {
		t.Errorf("capped document lost precision or the marker: %.80s", got)
	}
}

func TestBinaryValuesAreSentAsTheirSize(t *testing.T) {
	caller := map[string]any{"image": []byte{1, 2, 3}, "parts": []any{[]byte("abcd"), "text"}}
	for name, tc := range map[string]struct {
		value any
		want  string
	}{
		"bytes":          {[]byte("hello"), `"[binary 5 bytes]"`},
		"nested":         {caller, `{"image":"[binary 3 bytes]","parts":["[binary 4 bytes]","text"]}`},
		"raw JSON":       {json.RawMessage(`{"ok":true}`), `{"ok":true}`},
		"struct field":   {struct{ Data []byte }{[]byte{1}}, `{"Data":"AQ=="}`},
		"empty, not nil": {[]byte{}, `"[binary 0 bytes]"`},
	} {
		if got := string(snapshot(tc.value)); got != tc.want {
			t.Errorf("%s: snapshot = %s, want %s", name, got, tc.want)
		}
	}
	if snapshot([]byte(nil)) != nil {
		t.Errorf("a nil []byte must be absent, like any nil value")
	}
	if _, ok := caller["image"].([]byte); !ok {
		t.Errorf("compactBinary must not change the caller's map")
	}
}
