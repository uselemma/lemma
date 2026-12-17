package lemma

import (
	"fmt"
	"log/slog"
	"sync"
	"time"
)

// droppedTraceWarningWindow is the window for repeat dropped-trace warnings,
// the same as the TypeScript and Python clients'. The first drop warns with
// its trace ID and cause; drops inside the window are counted, and the next
// drop after it warns with that count. Keeps the app's logs readable and
// bounded during an outage or a bad key, while the first drop stays visible.
const droppedTraceWarningWindow = 60 * time.Second

// droppedTraceWarnings rate-limits one client's dropped-trace warnings.
type droppedTraceWarnings struct {
	mu sync.Mutex
	// quietUntil ends the window: drops before it are counted, not logged.
	quietUntil time.Time
	// suppressed counts the drops since the last warning.
	suppressed int
}

// claim counts a drop. It reports whether this drop should warn and, when it
// should, how many earlier drops went unlogged since the last warning.
func (w *droppedTraceWarnings) claim(now time.Time) (warn bool, suppressed int) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if now.Before(w.quietUntil) {
		w.suppressed++
		return false, 0
	}
	suppressed = w.suppressed
	w.suppressed = 0
	w.quietUntil = now.Add(droppedTraceWarningWindow)
	return true, suppressed
}

// reportDroppedTrace warns that a send gave up on a trace. err is the error
// [Trace.End] returns, which already names the trace and the cause. The
// logger is the caller's code, so a panic in it is contained: a dropped trace
// never panics.
func (c *Client) reportDroppedTrace(err error) {
	defer func() { _ = recover() }()
	warn, suppressed := c.droppedTraces.claim(c.now())
	if !warn {
		return
	}
	message := err.Error() + "."
	if suppressed > 0 {
		message += fmt.Sprintf(" %d more dropped since the last warning.", suppressed)
	}
	message += fmt.Sprintf(" Drops in the next %ds are counted, not logged.", int(droppedTraceWarningWindow/time.Second))
	logger := c.logger
	if logger == nil {
		// Read at warn time, so a default the app sets after NewClient applies.
		logger = slog.Default()
	}
	logger.Warn(message)
}
