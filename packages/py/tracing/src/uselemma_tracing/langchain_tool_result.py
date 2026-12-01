"""Soft-error detection for a LangChain tool's result.

A tool called with a ToolCall (LangGraph ``ToolNode``, ``create_agent``) ends
with a ``ToolMessage`` that wraps its result, so the failure is read from the
message's content or artifact, or from its ``error`` status when the tool's own
error handler turned an exception into the content.
"""

from __future__ import annotations

from typing import Any

from .tool_result import content_text, tool_result_error

try:
    from langchain_core.messages import ToolMessage
except ImportError:  # pragma: no cover - langchain is an optional extra

    class ToolMessage:
        """Stand-in that no tool result is an instance of."""


TOOL_ERROR_FALLBACK = "Tool returned an error result"


def tool_end_error(output: Any) -> str | None:
    """The soft failure in a tool's result, or None when it succeeded."""
    if not isinstance(output, ToolMessage):
        return tool_result_error(output)
    content = output.content
    text = content.strip() if isinstance(content, str) else content_text(content)
    error = tool_result_error(text) or tool_result_error(output.artifact)
    if error is None and output.status == "error":
        error = text or TOOL_ERROR_FALLBACK
    return error
