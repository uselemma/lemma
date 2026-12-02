package lemma

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
)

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
