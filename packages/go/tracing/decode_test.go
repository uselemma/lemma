package lemma

import (
	"encoding/json"
	"strings"
	"testing"
)

type decodedPayload struct {
	ProjectID string       `json:"project_id"`
	Trace     decodedTrace `json:"trace"`
}

type decodedTrace struct {
	ID         string         `json:"id"`
	Name       string         `json:"name"`
	Input      any            `json:"input"`
	Output     any            `json:"output"`
	Metadata   map[string]any `json:"metadata"`
	ThreadID   string         `json:"thread_id"`
	UserID     string         `json:"user_id"`
	Release    string         `json:"release"`
	StartedAt  string         `json:"started_at"`
	EndedAt    string         `json:"ended_at"`
	DurationMs *int64         `json:"duration_ms"`
	Status     string         `json:"status"`
	Error      string         `json:"error"`
	Spans      []decodedSpan  `json:"spans"`
}

type decodedSpan struct {
	ID         string           `json:"id"`
	ParentID   string           `json:"parent_id"`
	Name       string           `json:"name"`
	Type       string           `json:"type"`
	Input      any              `json:"input"`
	Output     any              `json:"output"`
	Metadata   map[string]any   `json:"metadata"`
	Attributes map[string]any   `json:"attributes"`
	StartedAt  string           `json:"started_at"`
	EndedAt    string           `json:"ended_at"`
	DurationMs *int64           `json:"duration_ms"`
	Status     string           `json:"status"`
	Error      string           `json:"error"`
	Model      string           `json:"model"`
	ToolName   string           `json:"tool_name"`
	Usage      map[string]int64 `json:"usage"`
}

func (p decodedPayload) span(t *testing.T, name string) decodedSpan {
	t.Helper()
	for _, span := range p.Trace.Spans {
		if span.Name == name {
			return span
		}
	}
	t.Fatalf("no span named %q", name)
	return decodedSpan{}
}

func (p decodedPayload) names() []string {
	names := make([]string, 0, len(p.Trace.Spans))
	for _, span := range p.Trace.Spans {
		names = append(names, span.Name)
	}
	return names
}

func equalJSON(t *testing.T, got any, want string) {
	t.Helper()
	gotJSON, _ := json.Marshal(got)
	var wantValue any
	if err := json.Unmarshal([]byte(want), &wantValue); err != nil {
		t.Fatalf("bad expectation %s: %v", want, err)
	}
	wantJSON, _ := json.Marshal(wantValue)
	if string(gotJSON) != string(wantJSON) {
		t.Errorf("got  %s\nwant %s", gotJSON, wantJSON)
	}
}

func equalStrings(t *testing.T, got, want []string) {
	t.Helper()
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Errorf("got %v, want %v", got, want)
	}
}

// runSampleAgent is the representative happy path: a generation that requests
