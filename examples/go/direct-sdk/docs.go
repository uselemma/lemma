package main

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
)

const (
	agentName = "lemma-docs-agent"
	model     = "gpt-4o-mini"

	docsOrigin = "https://docs.uselemma.ai"
	docsIndex  = docsOrigin + "/llms.txt"

	systemPrompt = `You are Lemma's documentation assistant. Answer questions about Lemma (the tracing SDK, dashboard, integrations, and trace contract) using only the documentation tools.

Workflow:
1. Call list_docs to see the catalog of live pages.
2. Call read_doc on the most relevant page or pages. Prefer the .md URLs from the catalog.
3. Answer from those pages. Quote APIs, env vars, and file names as they appear in the docs.

If the docs do not cover the question, say so. Do not invent SDK methods, environment variables, or dashboard features.`

	listDocsDescription = "List the live Lemma documentation catalog (titles, URLs, and short descriptions). Call this before read_doc so you pick a real page."

	readDocDescription = "Fetch one Lemma documentation page as markdown. Pass a https://docs.uselemma.ai URL from list_docs, or a docs path such as /tracing/instrumentation/setup."
)

func executeDocsTool(ctx context.Context, name string, args map[string]any) (string, error) {
	switch name {
	case "list_docs":
		return fetchText(ctx, "list_docs", docsIndex)
	case "read_doc":
		raw, _ := args["url"].(string)
		if strings.TrimSpace(raw) == "" {
			return "", fmt.Errorf("read_doc requires a string url argument")
		}
		markdownURL, err := toMarkdownDocsURL(raw)
		if err != nil {
			return "", err
		}
		return fetchText(ctx, "read_doc", markdownURL)
	default:
		return "", fmt.Errorf("Unknown tool: %s", name)
	}
}

// toMarkdownDocsURL turns a docs URL or path into the page's .md URL, and
// rejects anything outside docs.uselemma.ai.
func toMarkdownDocsURL(raw string) (string, error) {
	href := strings.TrimSpace(raw)
	if strings.HasPrefix(href, "/") {
		href = docsOrigin + href
	}
	parsed, err := url.Parse(href)
	if err != nil || parsed.Host == "" {
		return "", fmt.Errorf("read_doc expected a docs.uselemma.ai URL or path, got %q", raw)
	}
	if parsed.Scheme+"://"+parsed.Host != docsOrigin {
		return "", fmt.Errorf("read_doc only accepts https://docs.uselemma.ai URLs")
	}
	if !strings.HasSuffix(parsed.Path, ".md") {
		parsed.Path = strings.TrimSuffix(parsed.Path, "/") + ".md"
	}
	return parsed.String(), nil
}

func fetchText(ctx context.Context, label, target string) (string, error) {
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return "", err
	}
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		return "", err
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode > 299 {
		return "", fmt.Errorf("%s failed: %s", label, response.Status)
	}
	body, err := io.ReadAll(response.Body)
	return string(body), err
}
