import type { TraceContext } from "./client";
import { lemmaDebug } from "./debug-mode";

/** Why a returned stream stopped: undefined when it ended or was cancelled. */
export type StreamFailure = { error: unknown } | undefined;

export type WrappedStream<T> = {
  /** Hand this to the caller in place of the original. */
  stream: T;
  /** Settles once the stream was read to the end, cancelled, or failed. */
  ended: Promise<StreamFailure>;
};

/**
 * A callback's returned stream, wrapped so the trace can wait for it.
 *
 * Only a plain, unlocked `ReadableStream` and a native async generator are
 * wrapped: every way of reading them goes through the wrapper, and the
 * wrapper has the same type. Anything else, such as a `ReadableStream`
 * subclass with its own methods or an object that is async iterable, comes
 * back undefined, since a wrapper would either change its type or miss reads
 * made through its own methods.
 */
export function wrapReturnedStream<T>(value: T): WrappedStream<T> | undefined {
  const kind = streamKind(value);
  if (!kind) return undefined;
  let settle!: (failure: StreamFailure) => void;
  const ended = new Promise<StreamFailure>((resolve) => {
    settle = resolve;
  });
  // Every exit path reports its outcome here; only the first one counts.
  let finished = false;
  const finish = (failure: StreamFailure) => {
    if (finished) return;
    finished = true;
    settle(failure);
  };
  const stream =
    kind === "readable"
      ? readableEndingWith(value as ReadableStream<unknown>, finish)
      : iterate(value as AsyncGenerator<unknown, unknown>, finish);
  return { stream: stream as T, ended };
}

/**
 * Keeps a callback trace open while the stream its callback returned is
 * read, and sends it with `send` once the stream ends, marked failed if the
 * stream failed. The stream isn't recorded as the root output. Undefined
 * when `value` isn't a stream that can be wrapped.
 */
export function holdTraceForStream<T>(
  value: T,
  context: TraceContext,
  send: () => Promise<void>,
): { stream: T; sent: Promise<void> } | undefined {
  const wrapped = wrapReturnedStream(value);
  if (!wrapped) return undefined;
  const sent = wrapped.ended.then((failure) => {
    if (failure) context.fail(failure.error);
    return send();
  });
  lemmaDebug("client", "trace stays open until the returned stream ends", {
    traceId: context.id,
  });
  return { stream: wrapped.stream, sent };
}

function streamKind(value: unknown): "readable" | "generator" | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  try {
    if (
      typeof ReadableStream !== "undefined" &&
      Object.getPrototypeOf(value) === ReadableStream.prototype &&
      !(value as ReadableStream).locked
    ) {
      return "readable";
    }
    if (Object.prototype.toString.call(value) === "[object AsyncGenerator]") {
      return "generator";
    }
  } catch {
    // A proxy whose traps throw is not a stream this can wrap.
  }
  return undefined;
}

function readableEndingWith<T>(
  source: ReadableStream<T>,
  finish: (failure: StreamFailure) => void,
): ReadableStream<T> {
  const reader = source.getReader();
  return new ReadableStream<T>(
    {
      async pull(controller) {
        // A rejected pull errors the wrapper with the same reason.
        const chunk = await reader.read().catch((error: unknown) => {
          finish({ error });
          throw error;
        });
        if (chunk.done) {
          finish(undefined);
          controller.close();
        } else {
          controller.enqueue(chunk.value);
        }
      },
      async cancel(reason) {
        finish(undefined);
        await reader.cancel(reason);
      },
    },
    // Reads from the source only when the caller reads.
    { highWaterMark: 0 },
  );
}

function iterate<T, R>(
  source: AsyncGenerator<T, R>,
  finish: (failure: StreamFailure) => void,
): AsyncGenerator<T, R> {
  let started = false;
  const wrapper = (async function* (): AsyncGenerator<T, R> {
    started = true;
    try {
      return yield* source;
    } catch (error) {
      finish({ error });
      throw error;
    } finally {
      finish(undefined);
    }
  })();
  // A generator closed before its first read never runs its body, so the
  // trace ends and the source closes here instead.
  const close = wrapper.return;
  const raise = wrapper.throw;
  wrapper.return = async (value) => {
    if (!started) {
      finish(undefined);
      await source.return(await value);
    }
    return close.call(wrapper, value);
  };
  wrapper.throw = async (error) => {
    if (!started) {
      finish({ error });
      await source.return(undefined as R);
    }
    return raise.call(wrapper, error);
  };
  return wrapper;
}
