package lemma

import (
	"context"
	"sync"
)

// pendingSends counts the sends a client has in flight, so [Client.Flush]
// can wait for them.
type pendingSends struct {
	mu    sync.Mutex
	count int
	// idle is closed when count returns to zero. It is nil while count is
	// zero.
	idle chan struct{}
}

// begin counts one send and returns the function that ends it. The caller
// calls begin before the send can be observed, so a Flush that follows a
// [Trace.EndAsync] always waits for its send.
func (p *pendingSends) begin() (done func()) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.count == 0 {
		p.idle = make(chan struct{})
	}
	p.count++
	return p.end
}

func (p *pendingSends) end() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.count--
	if p.count == 0 {
		close(p.idle)
		p.idle = nil
	}
}

// wait blocks until it sees no send in flight, or ctx is done. A send that
// begins as the last one ends keeps it waiting: it checks the count again
// each time the count reaches zero.
func (p *pendingSends) wait(ctx context.Context) error {
	for {
		p.mu.Lock()
		idle := p.idle
		p.mu.Unlock()
		if idle == nil {
			return nil
		}
		select {
		case <-idle:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

// Flush waits until no send of this client is in flight: each
// [Trace.EndAsync] already called, and each [Trace.End] running in another
// goroutine, is delivered or dropped. A send that starts while Flush waits is
// waited for too; one that starts after Flush returns is not. Call it before
// the process exits, so traces ended with EndAsync aren't lost.
//
// Flush returns nil once nothing is in flight, and ctx's error when ctx is
// done first; the sends still in flight continue. It never returns a delivery
// error: a dropped trace is logged through [Config.Logger]. Each send gives
// up within about 10s, but a client that keeps starting sends may never be
// idle, so pass a ctx with a deadline. A nil client returns nil.
func (c *Client) Flush(ctx context.Context) error {
	if c == nil {
		return nil
	}
	return c.sends.wait(ctx)
}
