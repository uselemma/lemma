package lemma

import "fmt"

// deliveryState is where a trace is in being sent to Lemma. Every change to
// it goes through deliveryTransition:
//
//	state      event        next       End's action
//	unsent     end          sending    seal: close the trace, build the request, send it
//	failed     end          sending    resend the request the first End built
//	sending    end          sending    await the send in flight and return its result
//	delivered  end          delivered  await: the last send already returned nil (terminal)
//	dropped    end          dropped    await: the build error is already recorded (terminal)
//	sending    sent         delivered
//	sending    failed       failed
//	sending    unbuildable  dropped
//
// Every other pair is a bug in this package and panics.
type deliveryState int

const (
	deliveryUnsent deliveryState = iota
	deliverySending
	deliveryDelivered
	deliveryFailed
	// deliveryDropped is a trace whose request couldn't be built. Nothing
	// was sent, and resending can't help.
	deliveryDropped
)

func (s deliveryState) String() string {
	switch s {
	case deliveryUnsent:
		return "unsent"
	case deliverySending:
		return "sending"
	case deliveryDelivered:
		return "delivered"
	case deliveryFailed:
		return "failed"
	case deliveryDropped:
		return "dropped"
	}
	return fmt.Sprintf("deliveryState(%d)", int(s))
}

// deliveryEvent is what moves a trace between delivery states.
type deliveryEvent int

const (
	// eventEnd is a call to [Trace.End].
	eventEnd deliveryEvent = iota
	// eventSent is a send that Lemma accepted.
	eventSent
	// eventFailed is a send that failed; the same request can be sent again.
	eventFailed
	// eventUnbuildable is a first End that couldn't seal the trace or build
	// its request.
	eventUnbuildable
)

func (e deliveryEvent) String() string {
	switch e {
	case eventEnd:
		return "end"
	case eventSent:
		return "sent"
	case eventFailed:
		return "failed"
	case eventUnbuildable:
		return "unbuildable"
	}
	return fmt.Sprintf("deliveryEvent(%d)", int(e))
}

// endAction is what [Trace.End] does after its transition.
type endAction int

const (
	// actionNone: the event isn't an End.
	actionNone endAction = iota
	actionSeal
	actionResend
	// actionAwait waits for the last attempt and returns its result. That
	// attempt has already finished for a delivered or dropped trace.
	actionAwait
)

// deliveryStep is one row of the transition table.
type deliveryStep struct {
	next   deliveryState
	action endAction
}

// deliveryTransition is the one transition table for delivery. An illegal
// pair means this package broke its own invariant, so it panics; End's
// recovery turns that into an error for the caller.
func deliveryTransition(state deliveryState, event deliveryEvent) deliveryStep {
	switch event {
	case eventEnd:
		switch state {
		case deliveryUnsent:
			return deliveryStep{deliverySending, actionSeal}
		case deliveryFailed:
			return deliveryStep{deliverySending, actionResend}
		case deliverySending:
			return deliveryStep{deliverySending, actionAwait}
		case deliveryDelivered:
			return deliveryStep{deliveryDelivered, actionAwait}
		case deliveryDropped:
			return deliveryStep{deliveryDropped, actionAwait}
		}
	case eventSent:
		if state == deliverySending {
			return deliveryStep{deliveryDelivered, actionNone}
		}
	case eventFailed:
		if state == deliverySending {
			return deliveryStep{deliveryFailed, actionNone}
		}
	case eventUnbuildable:
		if state == deliverySending {
			return deliveryStep{deliveryDropped, actionNone}
		}
	}
	panic(fmt.Sprintf("lemma: illegal delivery transition: %s on %s", state, event))
}

// sendAttempt is one send of a trace. Every End that doesn't send waits on
// done of the last attempt and returns its err.
type sendAttempt struct {
	done chan struct{}
	err  error
}
