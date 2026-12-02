"""Trace a streamed response with a TraceHandle.

A callback trace (``lemma.trace`` / ``lemma.async_trace``) is sent when the
callback returns, before a returned generator is read. For a streamed response,
create a TraceHandle inside the generator and end it after the last chunk.

The docs, the package README and the lemma-tracing skill show this pattern;
``tests/test_trace_handle_streaming.py`` runs this file's ``stream_answer``.
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import AsyncIterator

from uselemma_tracing import Lemma, TraceHandle

logger = logging.getLogger(__name__)


async def stream_answer(
    lemma: Lemma,
    model_stream: AsyncIterator[str],
    user_message: str,
    thread_id: str,
    user_id: str,
) -> AsyncIterator[str]:
    trace = TraceHandle(
        lemma,
        name="support-agent",
        input=user_message,
        thread_id=thread_id,
        user_id=user_id,
    )
    generation = trace.start_generation(name="answer", input=user_message)
    parts = []
    try:
        async for chunk in model_stream:
            parts.append(chunk)
            yield chunk
    except Exception as exc:
        trace.fail(exc)
        raise
    finally:
        answer = "".join(parts)
        generation.end(output=answer)
        trace.output(answer)
        try:
            await asyncio.to_thread(trace.end)
        except Exception:
            # end() sends once, with no retry. Log it; never break the stream.
            logger.warning("Lemma trace not sent", exc_info=True)
