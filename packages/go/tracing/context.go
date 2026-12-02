package lemma

import "context"

type contextKey struct{}

type contextValue struct {
	trace *Trace
	span  *Span
}

// ContextWithTrace returns a context that carries t as the current trace and
// no current span.
func ContextWithTrace(ctx context.Context, t *Trace) context.Context {
	return context.WithValue(ctx, contextKey{}, contextValue{trace: t})
}

// ContextWithSpan returns a context that carries s as the current span, and
// its trace as the current trace. Children started from the returned context
// nest under s.
func ContextWithSpan(ctx context.Context, s *Span) context.Context {
	if s == nil {
		return ctx
	}
	return context.WithValue(ctx, contextKey{}, contextValue{trace: s.trace, span: s})
}

// TraceFromContext returns the current trace, or nil when ctx carries none.
// A nil *Trace is safe to call: every method is a no-op.
func TraceFromContext(ctx context.Context) *Trace {
	value, _ := ctx.Value(contextKey{}).(contextValue)
	return value.trace
}

// SpanFromContext returns the current span, or nil when ctx carries none.
// A nil *Span is safe to call: every method is a no-op.
func SpanFromContext(ctx context.Context) *Span {
	value, _ := ctx.Value(contextKey{}).(contextValue)
	return value.span
}

// StartSpan starts a span under the current span, or under the trace root when
// ctx carries no span. Honors valid opts.Type; defaults to [SpanTypeSpan]. The
// returned context carries the new span. Without a trace in ctx it returns ctx
// and a nil span.
func StartSpan(ctx context.Context, opts SpanOptions) (context.Context, *Span) {
	return startFromContext(ctx, opts, resolveSpanType(opts.Type))
}

// StartGeneration starts a generation (one LLM call) the way [StartSpan]
// starts a plain span.
func StartGeneration(ctx context.Context, opts SpanOptions) (context.Context, *Span) {
	return startFromContext(ctx, opts, SpanTypeGeneration)
}

// StartTool starts a tool call the way [StartSpan] starts a plain span.
func StartTool(ctx context.Context, opts SpanOptions) (context.Context, *Span) {
	return startFromContext(ctx, opts, SpanTypeTool)
}

// StartRetrieval starts a retrieval span the way [StartSpan] starts a plain
// span.
func StartRetrieval(ctx context.Context, opts SpanOptions) (context.Context, *Span) {
	return startFromContext(ctx, opts, SpanTypeRetrieval)
}

// StartEmbedding starts an embedding span the way [StartSpan] starts a plain
// span.
func StartEmbedding(ctx context.Context, opts SpanOptions) (context.Context, *Span) {
	return startFromContext(ctx, opts, SpanTypeEmbedding)
}

// StartReranker starts a reranker span the way [StartSpan] starts a plain span.
func StartReranker(ctx context.Context, opts SpanOptions) (context.Context, *Span) {
	return startFromContext(ctx, opts, SpanTypeReranker)
}

// StartGuardrail starts a guardrail span the way [StartSpan] starts a plain
// span.
func StartGuardrail(ctx context.Context, opts SpanOptions) (context.Context, *Span) {
	return startFromContext(ctx, opts, SpanTypeGuardrail)
}

func startFromContext(ctx context.Context, opts SpanOptions, spanType SpanType) (context.Context, *Span) {
	value, _ := ctx.Value(contextKey{}).(contextValue)
	if normalizeNonBlank(opts.ParentID) == "" && value.span != nil {
		opts.ParentID = value.span.id
	}
	span := value.trace.start(opts, spanType)
	if span == nil {
		return ctx, nil
	}
	return ContextWithSpan(ctx, span), span
}
