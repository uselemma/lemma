package lemma

import (
	"encoding/json"
	"strings"
	"testing"
)

type decodedPayload struct {
	SchemaVersion int          `json:"schema_version"`
	ProjectID     string       `json:"project_id"`
	Trace         decodedTrace `json:"trace"`
}

type decodedTrace struct {
	ID          string         `json:"id"`
	Name        string         `json:"name"`
	Input       any            `json:"input"`
	Output      any            `json:"output"`
	Status      string         `json:"status"`
	Error       string         `json:"error"`
	ThreadID    string         `json:"thread_id"`
	UserID      string         `json:"user_id"`
	Release     string         `json:"release"`
	Environment string         `json:"environment"`
	Tags        []string       `json:"tags"`
	StartedAt   string         `json:"started_at"`
	EndedAt     string         `json:"ended_at"`
	DurationMs  *int64         `json:"duration_ms"`
	Metadata    map[string]any `json:"metadata"`
	Spans       []decodedSpan  `json:"spans"`
}

type decodedSpan struct {
	ID             string         `json:"id"`
	ParentID       string         `json:"parent_id"`
	Name           string         `json:"name"`
	Type           string         `json:"type"`
	Input          any            `json:"input"`
	Output         any            `json:"output"`
	StartedAt      string         `json:"started_at"`
	EndedAt        string         `json:"ended_at"`
	DurationMs     *int64         `json:"duration_ms"`
	Status         string         `json:"status"`
	Error          string         `json:"error"`
	InputMimeType  string         `json:"input_mime_type"`
	OutputMimeType string         `json:"output_mime_type"`
	Metadata       map[string]any `json:"metadata"`
	Attributes     map[string]any `json:"attributes"`

	Model                   string           `json:"model"`
	Provider                string           `json:"provider"`
	InvocationParameters    map[string]any   `json:"invocation_parameters"`
	Tools                   []map[string]any `json:"tools"`
	LLMInputMessages        []map[string]any `json:"llm_input_messages"`
	LLMOutputMessages       []map[string]any `json:"llm_output_messages"`
	Usage                   map[string]int64 `json:"usage"`
	FinishReason            string           `json:"finish_reason"`
	TimeToFirstTokenMs      *float64         `json:"time_to_first_token_ms"`
	PromptTemplate          string           `json:"prompt_template"`
	PromptTemplateVariables map[string]any   `json:"prompt_template_variables"`
	PromptTemplateVersion   string           `json:"prompt_template_version"`

	ToolName          string         `json:"tool_name"`
	ToolCallID        string         `json:"tool_call_id"`
	ToolDescription   string         `json:"tool_description"`
	ToolParameters    map[string]any `json:"tool_parameters"`
	UserFacingMessage string         `json:"user_facing_message"`

	RetrievalDocuments      []map[string]any `json:"retrieval_documents"`
	RerankerInputDocuments  []map[string]any `json:"reranker_input_documents"`
	RerankerOutputDocuments []map[string]any `json:"reranker_output_documents"`
	GuardrailTriggered      *bool            `json:"guardrail_triggered"`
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
