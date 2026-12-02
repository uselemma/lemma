import copy
import json
import sys
import threading
from datetime import timedelta

import pytest

from helpers import PROJECT_ID, make_transport
from uselemma_tracing import langchain, langgraph, off_loop


def test_langchain_records_generation_retriever_and_tool_children():
    calls = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
    )

    handler.on_chain_start(
        {"id": ["langchain", "chains", "RunnableSequence"]},
        {"input": "where is my order?"},
        run_id="chain-1",
        metadata={"thread_id": "thread-1", "user_id": "user-1"},
        name="support-agent",
    )
    handler.on_llm_start(
        {
            "id": ["langchain", "chat_models", "openai", "ChatOpenAI"],
            "kwargs": {"model": "gpt-4o"},
        },
        ["where is my order?"],
        run_id="llm-1",
        parent_run_id="chain-1",
    )
    handler.on_llm_end(
        {"generations": [[{"text": "I should search docs."}]]},
        run_id="llm-1",
    )
    handler.on_retriever_start(
        {"id": ["langchain", "retrievers", "VectorStoreRetriever"]},
        "order",
        run_id="retriever-1",
        parent_run_id="chain-1",
    )
    handler.on_retriever_end([{"page_content": "Shipping docs"}], run_id="retriever-1")
    handler.on_tool_start(
        {"name": "search_docs"},
        {"query": "order"},
        run_id="tool-1",
        parent_run_id="chain-1",
    )
    handler.on_tool_end([{"title": "Shipping"}], run_id="tool-1")
    handler.on_chain_end({"answer": "It arrives Friday."}, run_id="chain-1")

    body = calls[0]["body"]
    assert body["trace"]["name"] == "support-agent"
    assert body["trace"]["input"] == "where is my order?"
    assert body["trace"]["output"] == "It arrives Friday."
    assert body["trace"]["thread_id"] == "thread-1"
    assert body["trace"]["user_id"] == "user-1"
    assert body["trace"]["metadata"] == {
        "thread_id": "thread-1",
        "user_id": "user-1",
        "langchain_run_id": "chain-1",
    }

    generation, retriever, tool = body["trace"]["spans"]
    assert generation["name"] == "ChatOpenAI"
    assert generation["type"] == "generation"
    assert generation["llm_input_messages"] == [
        {"role": "user", "content": "where is my order?"}
    ]
    assert generation["llm_output_messages"] == [
        {"role": "assistant", "content": "I should search docs."}
    ]
    assert "input" not in generation
    assert "output" not in generation
    assert generation["model"] == "gpt-4o"
    assert generation["provider"] == "openai"
    assert retriever["name"] == "VectorStoreRetriever"
    assert retriever["type"] == "retrieval"
    assert retriever["retrieval_documents"] == [{"content": "Shipping docs"}]
    assert tool["name"] == "search_docs"
    assert tool["type"] == "tool"
    assert tool["tool_name"] == "search_docs"
    assert tool["output"] == [{"title": "Shipping"}]


def test_llm_end_emits_usage_from_llm_output_token_usage():
    calls = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
    )

    handler.on_llm_start(
        {"id": ["langchain_openai", "chat_models", "ChatOpenAI"], "kwargs": {"model": "gpt-4o"}},
        ["hello"],
        run_id="llm-usage",
    )
    handler.on_llm_end(
        {
            "generations": [[{"text": "hi"}]],
            "llm_output": {
                "tokenUsage": {
                    "promptTokens": 12,
                    "completionTokens": 3,
                    "totalTokens": 15,
                }
            },
        },
        run_id="llm-usage",
    )

    body = calls[0]["body"]
    span = body["trace"]["spans"][0]
    assert span["usage"] == {"input_tokens": 12, "output_tokens": 3}
    assert span["provider"] == "openai"
    assert "llm.provider" not in span["attributes"]
    assert "gen_ai.usage.input_tokens" not in span["attributes"]
    assert span["attributes"]["lemma.sdk.integration"] == "langchain"
    assert span["attributes"]["lemma.sdk.language"] == "python"


def test_chat_model_end_stamps_response_metadata_model_name():
    calls = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
    )

    handler.on_chat_model_start(
        {
            "id": ["langchain", "chat_models", "fake", "FakeMessagesListChatModel"],
            "name": "FakeMessagesListChatModel",
            "kwargs": {"responses": [{"type": "ai", "content": "It arrives Friday."}]},
        },
        [[{"type": "human", "content": "where is my order?"}]],
        run_id="llm-fake",
    )
    handler.on_llm_end(
        {
            "generations": [
                [
                    {
                        "text": "It arrives Friday.",
                        "message": {
                            "type": "ai",
                            "content": "It arrives Friday.",
                            "response_metadata": {"model_name": "gpt-4o-mini"},
                        },
                    }
                ]
            ]
        },
        run_id="llm-fake",
    )

    span = calls[0]["body"]["trace"]["spans"][0]
    assert span["type"] == "generation"
    assert span["model"] == "gpt-4o-mini"
    assert "llm.model_name" not in span["attributes"]
    assert "gen_ai.request.model" not in span["attributes"]
    assert "ai.model.id" not in span["attributes"]


def test_chat_model_reads_ls_model_name_from_run_metadata():
    """Non-serializable chat models still get model identity from ls_* metadata."""
    calls = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
    )

    handler.on_chain_start(
        {"name": "agent"},
        {},
        run_id="root",
        metadata={"thread_id": "t"},
    )
    handler.on_chat_model_start(
        {
            "lc": 1,
            "type": "not_implemented",
            "id": ["langchain_perplexity", "chat_models", "ChatPerplexity"],
        },
        [[{"role": "user", "content": "hi"}]],
        run_id="llm",
        parent_run_id="root",
        invocation_params={},
        metadata={"ls_model_name": "sonar-pro", "ls_provider": "perplexity"},
    )
    handler.on_llm_end(
        {"generations": [[{"text": "ok", "message": None}]]},
        run_id="llm",
    )
    handler.on_chain_end({}, run_id="root")

    span = next(
        s for s in calls[0]["body"]["trace"]["spans"] if s.get("type") == "generation"
    )
    assert span["model"] == "sonar-pro"
    assert span["provider"] == "perplexity"
    assert "llm.model_name" not in span["attributes"]
    assert "llm.provider" not in span["attributes"]


def test_llm_start_reads_ls_identity_from_run_metadata_when_class_id_is_unknown():
    calls = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
    )

    handler.on_llm_start(
        {"lc": 1, "type": "not_implemented", "id": ["custom_pkg", "llms", "CustomLLM"]},
        ["hello"],
        run_id="llm-meta",
        invocation_params={},
        metadata={"ls_model_name": "custom-7b", "ls_provider": "acme"},
    )
    handler.on_llm_end(
        {"generations": [[{"text": "hi"}]]},
        run_id="llm-meta",
    )

    span = calls[0]["body"]["trace"]["spans"][0]
    assert span["model"] == "custom-7b"
    assert span["provider"] == "acme"


def test_serialized_kwargs_model_wins_over_run_metadata():
    calls = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
    )

    handler.on_chat_model_start(
        {
            "id": ["langchain_openai", "chat_models", "ChatOpenAI"],
            "kwargs": {"model": "gpt-4o"},
        },
        [[{"type": "human", "content": "hi"}]],
        run_id="llm-kw",
        invocation_params={"model": "gpt-4o"},
        metadata={"ls_model_name": "sonar-pro"},
    )
    handler.on_llm_end(
        {"generations": [[{"text": "ok"}]]},
        run_id="llm-kw",
    )

    span = calls[0]["body"]["trace"]["spans"][0]
    assert span["model"] == "gpt-4o"
    assert span["provider"] == "openai"


def test_standalone_chat_model_finalizes_one_owned_trace():
    calls = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
    )

    handler.on_chat_model_start(
        {
            "id": ["langchain_openai", "chat_models", "ChatOpenAI"],
            "kwargs": {"model": "gpt-4o-mini"},
        },
        [
            [
                {"type": "system", "content": "Be brief."},
                {"type": "human", "content": "hello"},
            ]
        ],
        run_id="llm-solo",
        metadata={"conversation_id": "conv-9", "customer_id": "cust-3"},
        invocation_params={"temperature": 0},
    )
    handler.on_llm_end(
        {
            "generations": [
                [
                    {
                        "message": {
                            "type": "ai",
                            "content": "hi there",
                            "tool_calls": [{"id": "call_1", "name": "noop", "args": {}}],
                        }
                    }
                ]
            ]
        },
        run_id="llm-solo",
    )
    # Owned LLM ends with tool_calls defer finalize until flush / final answer.
    handler.flush()

    assert len(calls) == 1
    body = calls[0]["body"]
    assert body["trace"]["name"] == "ChatOpenAI"
    assert body["trace"]["input"] == "hello"
    assert body["trace"]["output"] == {
        "role": "assistant",
        "content": "hi there",
        "tool_calls": [{"id": "call_1", "name": "noop", "arguments": "{}"}],
    }
    assert body["trace"]["thread_id"] == "conv-9"
    span = body["trace"]["spans"][0]
    assert span["type"] == "generation"
    assert span["model"] == "gpt-4o-mini"
    assert span["provider"] == "openai"
    assert span["llm_input_messages"] == [
        {"role": "system", "content": "Be brief."},
        {"role": "user", "content": "hello"},
    ]
    assert "input" not in span


def test_configurable_conversation_and_user_keys():
    calls = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
        thread_id_key="conversation_id",
        user_id_key="customer_id",
    )

    handler.on_chain_start(
        {"name": "agent"},
        "hi",
        run_id="chain-1",
        tags=["conversation_id:from-tag"],
        metadata={
            "conversation_id": "conv-meta",
            "customer_id": "cust-meta",
            "user_id": "ignored",
        },
    )
    handler.on_chain_end("ok", run_id="chain-1")

    body = calls[0]["body"]
    assert body["trace"]["thread_id"] == "conv-meta"
    assert body["trace"]["user_id"] == "cust-meta"


def test_concurrent_roots_and_missing_parent_isolation():
    calls = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
    )

    handler.on_chain_start({"name": "a"}, "one", run_id="chain-a")
    handler.on_chain_start({"name": "b"}, "two", run_id="chain-b")
    handler.on_llm_start(
        {
            "id": ["langchain", "chat_models", "openai", "ChatOpenAI"],
            "kwargs": {"model": "gpt-4o"},
        },
        ["orphan"],
        run_id="llm-orphan",
        parent_run_id="missing-parent",
    )
    handler.on_llm_end(
        {"generations": [[{"text": "orphan-out"}]]},
        run_id="llm-orphan",
    )
    handler.on_chain_end("out-a", run_id="chain-a")
    handler.on_chain_end("out-b", run_id="chain-b")

    assert len(calls) == 3
    by_name = {call["body"]["trace"]["name"]: call["body"]["trace"] for call in calls}
    assert by_name["a"]["input"] == "one"
    assert by_name["a"]["output"] == "out-a"
    assert by_name["b"]["input"] == "two"
    assert by_name["b"]["output"] == "out-b"
    assert by_name["a"].get("spans") in (None, [])
    assert by_name["ChatOpenAI"]["input"] == "orphan"
    assert by_name["ChatOpenAI"]["output"] == "orphan-out"
    assert len(by_name["ChatOpenAI"]["spans"]) == 1


def test_langsmith_traceable_ghost_parent_stays_one_root(monkeypatch):
    """Unknown parent that is the active LangSmith node aliases to a known ancestor."""
    import uuid

    root_id = str(uuid.uuid4())
    ghost_id = str(uuid.uuid4())
    mid_ghost_id = str(uuid.uuid4())
    llm_id = str(uuid.uuid4())
    dotted = (
        f"20240101T000000000000Z{root_id}"
        f".20240101T000001000000Z{mid_ghost_id}"
        f".20240101T000002000000Z{ghost_id}"
    )

    class _Tree:
        id = ghost_id
        dotted_order = dotted

    monkeypatch.setattr(
        "uselemma_tracing.langsmith_parent._get_tracing_context",
        lambda: {"parent": _Tree()},
    )

    calls = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
    )
    handler.on_chain_start({"name": "support-agent"}, "hello", run_id=root_id)
    handler.on_chat_model_start(
        {
            "id": ["langchain", "chat_models", "openai", "ChatOpenAI"],
            "kwargs": {"model": "gpt-4o"},
        },
        [[{"type": "human", "content": "hello"}]],
        run_id=llm_id,
        parent_run_id=ghost_id,
    )
    handler.on_llm_end(
        {"generations": [[{"text": "hi"}]]},
        run_id=llm_id,
    )
    handler.on_chain_end("hi", run_id=root_id)

    assert len(calls) == 1
    trace = calls[0]["body"]["trace"]
    assert trace["name"] == "support-agent"
    assert len(trace["spans"]) == 1
    assert trace["spans"][0]["type"] == "generation"


def test_unknown_parent_not_active_run_tree_stays_isolated(monkeypatch):
    import uuid

    ghost_id = str(uuid.uuid4())
    other_id = str(uuid.uuid4())

    class _Tree:
        id = other_id
        dotted_order = f"20240101T000000000000Z{other_id}"

    monkeypatch.setattr(
        "uselemma_tracing.langsmith_parent._get_tracing_context",
        lambda: {"parent": _Tree()},
    )

    calls = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
    )
    handler.on_llm_start(
        {
            "id": ["langchain", "chat_models", "openai", "ChatOpenAI"],
            "kwargs": {"model": "gpt-4o"},
        },
        ["orphan"],
        run_id="llm-orphan",
        parent_run_id=ghost_id,
    )
    handler.on_llm_end(
        {"generations": [[{"text": "orphan-out"}]]},
        run_id="llm-orphan",
    )

    assert len(calls) == 1
    assert calls[0]["body"]["trace"]["name"] == "ChatOpenAI"


def test_langsmith_ghost_parent_on_nested_chain_stays_one_root(monkeypatch):
    import uuid

    root_id = str(uuid.uuid4())
    ghost_id = str(uuid.uuid4())
    child_id = str(uuid.uuid4())
    dotted = (
        f"20240101T000000000000Z{root_id}.20240101T000001000000Z{ghost_id}"
    )

    class _Tree:
        id = ghost_id
        dotted_order = dotted

    monkeypatch.setattr(
        "uselemma_tracing.langsmith_parent._get_tracing_context",
        lambda: {"parent": _Tree()},
    )

    calls = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
    )
    handler.on_chain_start({"name": "support-agent"}, "hello", run_id=root_id)
    handler.on_chain_start(
        {"name": "inner"},
        "hello",
        run_id=child_id,
        parent_run_id=ghost_id,
    )
    handler.on_chain_end("inner-out", run_id=child_id)
    handler.on_chain_end("hello", run_id=root_id)

    assert len(calls) == 1
    trace = calls[0]["body"]["trace"]
    assert trace["name"] == "support-agent"
    assert len(trace["spans"]) == 1
    assert trace["spans"][0]["name"] == "inner"


def test_langchain_records_errors():
    calls = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
    )

    handler.on_chain_start({"name": "support-agent"}, "hello", run_id="chain-1")
    handler.on_tool_start(
        {"name": "lookup"}, "hello", run_id="tool-1", parent_run_id="chain-1"
    )
    handler.on_tool_error(RuntimeError("lookup failed"), run_id="tool-1")
    handler.on_chain_error(RuntimeError("agent failed"), run_id="chain-1")

    body = calls[0]["body"]
    assert body["trace"]["status"] == "ERROR"
    assert body["trace"]["error"] == "RuntimeError: agent failed"
    assert body["trace"]["spans"][0]["status"] == "ERROR"
    assert body["trace"]["spans"][0]["error"] == "RuntimeError: lookup failed"
    assert "output" not in body["trace"]["spans"][0]


def test_langchain_fails_root_for_message_less_exceptions():
    calls = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
    )

    handler.on_chain_start({"name": "support-agent"}, "hello", run_id="chain-1")
    handler.on_tool_start(
        {"name": "lookup"}, "hello", run_id="tool-1", parent_run_id="chain-1"
    )
    handler.on_tool_error(ValueError(), run_id="tool-1")
    handler.on_chain_error(RuntimeError(), run_id="chain-1")

    body = calls[0]["body"]
    assert body["trace"]["status"] == "ERROR"
    assert body["trace"]["error"] == "RuntimeError"
    assert body["trace"]["spans"][0]["status"] == "ERROR"
    assert body["trace"]["spans"][0]["error"] == "ValueError"


def test_langchain_records_is_error_tool_end_as_error_without_output():
    calls = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
    )

    handler.on_chain_start({"name": "support-agent"}, "hello", run_id="chain-1")
    handler.on_tool_start(
        {"name": "pdf_server_pdf"},
        {"query": "YAT"},
        run_id="tool-1",
        parent_run_id="chain-1",
    )
    handler.on_tool_end(
        {
            "content": [{"type": "text", "text": "Internal error: Validation error"}],
            "isError": True,
        },
        run_id="tool-1",
    )
    handler.on_chain_end({"ok": True}, run_id="chain-1")

    span = calls[0]["body"]["trace"]["spans"][0]
    assert span["name"] == "pdf_server_pdf"
    assert span["status"] == "ERROR"
    assert span["error"] == "Internal error: Validation error"
    assert "output" not in span


def test_langchain_records_payload_encoded_tool_failure_as_error():
    calls = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
    )

    handler.on_chain_start({"name": "support-agent"}, "hello", run_id="chain-1")
    handler.on_tool_start(
        {"name": "return_delivered_order_items"},
        {"order_id": "#W-001"},
        run_id="tool-1",
        parent_run_id="chain-1",
    )
    handler.on_tool_end(
        {
            "isError": False,
            "content": [
                {
                    "type": "text",
                    "text": json.dumps({"error": "Error: Payment method not found"}),
                }
            ],
            "structuredContent": {"error": "Error: Payment method not found"},
        },
        run_id="tool-1",
    )
    handler.on_chain_end({"ok": True}, run_id="chain-1")

    span = calls[0]["body"]["trace"]["spans"][0]
    assert span["name"] == "return_delivered_order_items"
    assert span["status"] == "ERROR"
    assert span["error"] == "Error: Payment method not found"
    assert "output" not in span


def test_records_inputs_outputs_and_errors():
    calls = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
    )

    handler.on_chain_start(
        {"name": "agent"},
        {"input": "secret"},
        run_id="chain-1",
        metadata={"thread_id": "t1", "user_id": "u1"},
    )
    handler.on_llm_start(
        {
            "id": ["langchain", "chat_models", "openai", "ChatOpenAI"],
            "kwargs": {"model": "gpt-4o"},
        },
        ["secret"],
        run_id="llm-1",
        parent_run_id="chain-1",
    )
    handler.on_llm_end(
        {"generations": [[{"text": "secret-out"}]]},
        run_id="llm-1",
    )
    handler.on_tool_start(
        {"name": "lookup"}, {"q": "secret"}, run_id="tool-1", parent_run_id="chain-1"
    )
    handler.on_tool_error(RuntimeError("boom"), run_id="tool-1")
    handler.on_chain_error(RuntimeError("failed"), run_id="chain-1")

    body = calls[0]["body"]
    assert body["trace"]["name"] == "agent"
    assert body["trace"]["status"] == "ERROR"
    assert body["trace"]["thread_id"] == "t1"
    assert body["trace"]["user_id"] == "u1"
    assert body["trace"]["input"] == "secret"
    assert body["trace"]["error"] == "RuntimeError: failed"
    assert body["trace"]["spans"][0]["type"] == "generation"
    assert body["trace"]["spans"][0]["model"] == "gpt-4o"
    assert body["trace"]["spans"][0]["llm_input_messages"] == [
        {"role": "user", "content": "secret"}
    ]
    assert body["trace"]["spans"][0]["llm_output_messages"] == [
        {"role": "assistant", "content": "secret-out"}
    ]
    assert body["trace"]["spans"][1]["status"] == "ERROR"
    assert body["trace"]["spans"][1]["error"] == "RuntimeError: boom"
    assert body["trace"]["spans"][1]["input"] == {"q": "secret"}
    assert body["trace"]["spans"][1].get("output") in (None, {})


def test_message_normalization_and_provider_from_class():
    calls = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
    )

    class HumanMessage:
        def __init__(self, content):
            self.content = content

        def get_type(self):
            return "human"

    class AIMessage:
        def __init__(self, content, tool_calls):
            self.content = content
            self.tool_calls = tool_calls

        def get_type(self):
            return "ai"

    class SystemMessage:
        def __init__(self, content):
            self.content = content

        def get_type(self):
            return "system"

    class ToolMessage:
        def __init__(self, content, tool_call_id):
            self.content = content
            self.tool_call_id = tool_call_id

        def get_type(self):
            return "tool"

    handler.on_chat_model_start(
        {
            "name": "ChatAnthropic",
            "id": ["langchain_anthropic", "chat_models", "ChatAnthropic"],
            "kwargs": {"model": "claude-3"},
        },
        [
            [
                SystemMessage("sys"),
                HumanMessage("ask"),
                AIMessage("prior", [{"id": "c0", "name": "x", "args": {}}]),
                ToolMessage("tool-result", "c0"),
            ]
        ],
        run_id="llm-1",
    )
    handler.on_llm_end(
        {
            "generations": [
                [
                    {
                        "message": AIMessage(
                            "done",
                            [{"id": "c1", "name": "search", "args": {"q": "1"}}],
                        )
                    }
                ]
            ]
        },
        run_id="llm-1",
    )
    # Owned LLM ends with tool_calls defer finalize until flush / final answer.
    handler.flush()

    span = calls[0]["body"]["trace"]["spans"][0]
    assert span["provider"] == "anthropic"
    assert span["model"] == "claude-3"
    assert span["llm_input_messages"] == [
        {"role": "system", "content": "sys"},
        {"role": "user", "content": "ask"},
        {
            "role": "assistant",
            "content": "prior",
            "tool_calls": [{"id": "c0", "name": "x", "arguments": "{}"}],
        },
        {
            "role": "tool",
            "content": "tool-result",
            "tool_call_id": "c0",
            "name": "x",
            "is_error": False,
        },
    ]
    assert span["llm_output_messages"] == [
        {
            "role": "assistant",
            "content": "done",
            "tool_calls": [{"id": "c1", "name": "search", "arguments": '{"q":"1"}'}],
        }
    ]
    assert "input" not in span
    assert "output" not in span


def test_flush_finalizes_once_and_shutdown_does_not_resend():
    calls = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
    )

    handler.on_chain_start({"name": "open"}, "hi", run_id="chain-1")
    handler.on_llm_start(
        {
            "id": ["langchain", "chat_models", "openai", "ChatOpenAI"],
            "kwargs": {"model": "gpt-4o"},
        },
        ["hi"],
        run_id="llm-1",
        parent_run_id="chain-1",
    )
    handler.on_llm_end({"generations": [[{"text": "partial"}]]}, run_id="llm-1")

    handler.flush()
    assert len(calls) == 1
    assert calls[0]["body"]["trace"]["name"] == "open"
    assert calls[0]["body"]["trace"]["input"] == "hi"
    assert calls[0]["body"]["trace"]["output"] == "partial"

    handler.on_chain_end("late", run_id="chain-1")
    handler.shutdown()
    assert len(calls) == 1


def test_langgraph_uses_default_agent_name_and_nested_node_spans():
    calls = []
    handler = langgraph(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
    )

    handler.on_chain_start({"name": "StateGraph"}, {"topic": "docs"}, run_id="graph-1")
    handler.on_chain_start(
        {"name": "retrieve"},
        {"topic": "docs"},
        run_id="node-1",
        parent_run_id="graph-1",
    )
    handler.on_chain_end({"docs": ["one"]}, run_id="node-1")
    handler.on_chain_start(
        {"name": "answer"},
        {"docs": ["one"]},
        run_id="node-2",
        parent_run_id="graph-1",
    )
    handler.on_chat_model_start(
        {
            "id": ["langchain", "chat_models", "openai", "ChatOpenAI"],
            "kwargs": {"model": "gpt-4o"},
        },
        [[{"type": "human", "content": "summarize docs"}]],
        run_id="llm-1",
        parent_run_id="node-2",
    )
    handler.on_llm_end(
        {"generations": [[{"text": "done summary"}]]},
        run_id="llm-1",
    )
    handler.on_chain_end({"answer": "done"}, run_id="node-2")
    handler.on_chain_end({"answer": "done"}, run_id="graph-1")

    body = calls[0]["body"]
    assert body["trace"]["name"] == "langgraph-agent"
    assert body["trace"]["input"] == {"topic": "docs"}
    assert body["trace"]["output"] == "done"
    names = [span["name"] for span in body["trace"]["spans"]]
    assert names == ["retrieve", "answer", "ChatOpenAI"]
    assert body["trace"]["spans"][0]["output"] == {"docs": ["one"]}
    assert body["trace"]["spans"][2]["parent_id"] == body["trace"]["spans"][1]["id"]
    assert body["trace"]["spans"][2]["provider"] == "openai"


def test_langgraph_extracts_current_turn_from_message_state():
    calls = []
    handler = langgraph(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
        thread_id_key="thread_id",
    )

    handler.on_chain_start(
        {"name": "StateGraph"},
        {
            "messages": [
                {"type": "human", "content": "first"},
                {"type": "ai", "content": "ack"},
                {"type": "human", "content": "second turn"},
            ]
        },
        run_id="graph-1",
        metadata={"thread_id": "tg-1"},
    )
    handler.on_chain_end(
        {
            "messages": [
                {"type": "human", "content": "second turn"},
                {"type": "ai", "content": "final answer"},
            ]
        },
        run_id="graph-1",
    )

    body = calls[0]["body"]
    assert body["trace"]["name"] == "langgraph-agent"
    assert body["trace"]["input"] == "second turn"
    assert body["trace"]["output"] == "final answer"
    assert body["trace"]["thread_id"] == "tg-1"


def test_langchain_forwards_release_onto_ingest_payload():
    calls = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
        release="1.8.3",
    )
    handler.on_chain_start(
        {"id": ["langchain", "chains", "RunnableSequence"]},
        {"input": "hi"},
        run_id="chain-1",
    )
    handler.on_chain_end({"answer": "ok"}, run_id="chain-1")
    assert calls[0]["body"]["trace"]["release"] == "1.8.3"


def test_langchain_flush_does_not_raise_on_ingest_503():
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=lambda _url, _headers, _body: (503, "nope"),
    )
    handler.on_chain_start({"name": "support-agent"}, "hi", run_id="chain-1")
    handler.on_chain_end("done", run_id="chain-1")
    handler.flush()


def test_langgraph_forwards_release_onto_ingest_payload():
    calls = []
    handler = langgraph(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
        release="1.8.3",
    )
    handler.on_chain_start({"name": "StateGraph"}, {"topic": "docs"}, run_id="graph-1")
    handler.on_chain_end({"answer": "done"}, run_id="graph-1")
    assert calls[0]["body"]["trace"]["release"] == "1.8.3"


def test_handler_exposes_langchain_callback_flags():
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
    )
    assert handler.run_inline is True
    assert handler.raise_error is False
    assert handler.ignore_llm is False
    assert handler.ignore_chain is False
    assert handler.ignore_agent is False
    assert handler.ignore_retriever is False
    assert handler.ignore_chat_model is False
    assert handler.ignore_retry is False
    assert handler.ignore_custom_event is False


def test_handler_is_langchain_base_callback_handler():
    from langchain_core.callbacks.base import BaseCallbackHandler

    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
    )
    assert isinstance(handler, BaseCallbackHandler)


def _issue_92_history():
    return [{"type": "human", "content": "x" * 4000}, {"type": "ai", "content": "y" * 4000}] * 12


def _issue_92_turn(handler, history):
    import uuid

    root = str(uuid.uuid4())
    handler.on_chain_start(
        {"name": "agent"},
        {"messages": history},
        run_id=root,
        parent_run_id=None,
        metadata={"thread_id": "t"},
    )
    for index in range(11):
        hook_id = str(uuid.uuid4())
        llm_id = str(uuid.uuid4())
        handler.on_chain_start(
            {"name": f"Middleware{index}.awrap_model_call"},
            {"messages": history},
            run_id=hook_id,
            parent_run_id=root,
        )
        handler.on_chat_model_start(
            {
                "id": ["langchain", "chat_models", "openai", "ChatOpenAI"],
                "kwargs": {"model": "gpt-4o"},
            },
            [[{"type": "human", "content": "latest"}]],
            run_id=llm_id,
            parent_run_id=hook_id,
        )
        handler.on_llm_end({"generations": [[{"text": "ok"}]]}, run_id=llm_id)
        handler.on_chain_end({"messages": history}, run_id=hook_id, parent_run_id=root)
    handler.on_chain_end({"messages": history}, run_id=root, parent_run_id=None)


def test_exclude_span_names_drops_middleware_hooks_and_nests_children():
    calls = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
        exclude_span_names=["*.awrap_model_call"],
    )
    history = _issue_92_history()
    _issue_92_turn(handler, history)

    body = calls[0]["body"]
    names = [span["name"] for span in body["trace"]["spans"]]
    assert all("awrap_model_call" not in name for name in names)
    assert names.count("ChatOpenAI") == 11
    assert all(span.get("parent_id") is None for span in body["trace"]["spans"])


def test_include_span_predicate_drops_middleware_hooks():
    calls = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
        include_span=lambda name: "awrap_model_call" not in name,
    )
    _issue_92_turn(handler, _issue_92_history())

    names = [span["name"] for span in calls[0]["body"]["trace"]["spans"]]
    assert all("awrap_model_call" not in name for name in names)
    assert names.count("ChatOpenAI") == 11


def test_issue_92_filtered_hooks_are_not_a_2mb_post():
    posted = []

    def transport(_url, _headers, body):
        posted.append(body)
        return 201, '{"ok":true}'

    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=transport,
        exclude_span_names=["*.awrap_model_call"],
    )
    _issue_92_turn(handler, _issue_92_history())

    assert posted
    assert len(posted[0]) < 200_000


def test_issue_92_payload_cap_keeps_post_under_budget():
    posted = []

    def transport(_url, _headers, body):
        posted.append(body)
        return 201, '{"ok":true}'

    unfiltered = []

    def measure(_url, _headers, body):
        unfiltered.append(body)
        return 201, '{"ok":true}'

    baseline = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=measure,
    )
    _issue_92_turn(baseline, _issue_92_history())
    assert len(unfiltered[0]) > 1_000_000

    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=transport,
        max_payload_bytes=64_000,
    )
    _issue_92_turn(handler, _issue_92_history())

    assert posted
    assert len(posted[0]) <= 64_000
    payload = json.loads(posted[0].decode())
    assert payload["trace"]["name"]
    assert payload["trace"]["spans"]
    assert any(
        isinstance(span.get("input"), dict) and span["input"].get("__lemma_truncated__")
        for span in payload["trace"]["spans"]
    )


def test_successful_none_outputs_record_explicit_marker():
    calls = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
        agent_name="ProbeAgent",
    )

    handler.on_chain_start(
        {"name": "agent"},
        {"messages": []},
        run_id="root",
        metadata={"thread_id": "t"},
    )
    handler.on_chain_start({"name": "hook"}, {}, run_id="hook", parent_run_id="root")
    handler.on_chain_end(None, run_id="hook")
    handler.on_tool_start(
        {"name": "log_event"}, "evt-1", run_id="tool", parent_run_id="root"
    )
    handler.on_tool_end(None, run_id="tool")
    handler.on_chain_start(
        {"name": "node_with_state"}, {}, run_id="node", parent_run_id="root"
    )
    handler.on_chain_end({}, run_id="node")
    handler.on_chain_end({"messages": []}, run_id="root")

    spans = {span["name"]: span for span in calls[0]["body"]["trace"]["spans"]}
    assert spans["hook"]["type"] == "span"
    assert spans["hook"]["output"] == {"result": "none"}
    assert spans["log_event"]["type"] == "tool"
    assert spans["log_event"]["output"] == {"result": "none"}
    assert spans["node_with_state"]["output"] == {}
    assert calls[0]["body"]["trace"]["output"] == {"messages": []}


def test_root_none_output_does_not_replace_trace_answer():
    calls = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
    )

    handler.on_chain_start({"name": "agent"}, {"messages": []}, run_id="root")
    handler.on_chain_end(None, run_id="root")

    body = calls[0]["body"]
    assert "output" not in body["trace"] or body["trace"].get("output") in (None, {})


def test_successful_llm_none_output_records_explicit_marker():
    calls = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
    )

    handler.on_chain_start({"name": "agent"}, "hi", run_id="root")
    handler.on_llm_start(
        {
            "id": ["langchain", "chat_models", "openai", "ChatOpenAI"],
            "kwargs": {"model": "gpt-4o"},
        },
        ["hi"],
        run_id="llm",
        parent_run_id="root",
    )
    handler.on_llm_end(None, run_id="llm")
    handler.on_chain_end({"answer": "ok"}, run_id="root")

    span = calls[0]["body"]["trace"]["spans"][0]
    assert span["name"] == "ChatOpenAI"
    assert span["type"] == "generation"
    assert span["output"] == {"result": "none"}


def test_excluded_intermediate_span_keeps_child_under_included_ancestor():
    calls = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
        exclude_span_names=["Middleware0.awrap_model_call"],
    )

    handler.on_chain_start({"name": "agent"}, {"input": "hi"}, run_id="root")
    handler.on_chain_start(
        {"name": "answer"},
        {"input": "hi"},
        run_id="node",
        parent_run_id="root",
    )
    handler.on_chain_start(
        {"name": "Middleware0.awrap_model_call"},
        {"input": "hi"},
        run_id="hook",
        parent_run_id="node",
    )
    handler.on_chat_model_start(
        {
            "id": ["langchain", "chat_models", "openai", "ChatOpenAI"],
            "kwargs": {"model": "gpt-4o"},
        },
        [[{"type": "human", "content": "hi"}]],
        run_id="llm",
        parent_run_id="hook",
    )
    handler.on_llm_end({"generations": [[{"text": "ok"}]]}, run_id="llm")
    handler.on_chain_end({"output": "ok"}, run_id="hook")
    handler.on_chain_end({"output": "ok"}, run_id="node")
    handler.on_chain_end({"output": "ok"}, run_id="root")

    spans = calls[0]["body"]["trace"]["spans"]
    names = [span["name"] for span in spans]
    assert names == ["answer", "ChatOpenAI"]
    assert spans[1]["parent_id"] == spans[0]["id"]


def _age_idle_trace(handler, trace_id, *, hours=3):
    from datetime import timedelta

    from uselemma_tracing.client import _now

    old = _now() - timedelta(hours=hours)
    stored = handler._traces[trace_id]
    stored.opened_at = old
    if stored.earliest_start is not None:
        stored.earliest_start = old
    if stored.latest_end is not None:
        stored.latest_end = old
    for run in handler._runs.values():
        if run.owning_trace_id == trace_id:
            run.started_at = old


def test_stale_open_traces_are_finalized_and_removed_from_handler_state(caplog):
    import logging
    from datetime import timedelta

    from uselemma_tracing.client import _now

    calls = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
        open_trace_ttl=timedelta(hours=2),
        eviction_interval=timedelta(0),
    )

    handler.on_chain_start({"name": "stale"}, "left hanging", run_id="stale-1")
    handler.on_llm_start(
        {"name": "ChatOpenAI"},
        ["left hanging"],
        run_id="llm-stale",
        parent_run_id="stale-1",
    )
    handler.on_chain_start({"name": "fresh"}, "still running", run_id="fresh-1")

    _age_idle_trace(handler, "stale-1", hours=3)
    handler._traces["fresh-1"].opened_at = _now() - timedelta(minutes=5)
    handler._runs["fresh-1"].started_at = _now() - timedelta(minutes=5)

    with caplog.at_level(logging.WARNING, logger="uselemma_tracing.langchain_eviction"):
        handler.on_chain_start({"name": "trigger"}, "sweep", run_id="trigger-1")

    assert "stale-1" not in handler._traces
    assert "stale-1" not in handler._runs
    assert "llm-stale" not in handler._runs
    assert "fresh-1" in handler._traces
    assert "fresh-1" in handler._runs
    assert "trigger-1" in handler._traces

    stale_payloads = [
        call["body"]["trace"] for call in calls if call["body"]["trace"]["name"] == "stale"
    ]
    assert len(stale_payloads) == 1
    assert stale_payloads[0]["input"] == "left hanging"
    assert stale_payloads[0].get("error") in (None, "")
    assert "Evicting 1 stale LangChain trace" in caplog.text
    assert "stale-1" in caplog.text

    before = len(calls)
    handler.flush()
    assert len(calls) == before + 2
    handler.shutdown()
    assert len(calls) == before + 2
    assert handler._traces == {}
    assert handler._runs == {}


def test_eviction_sweep_is_interval_gated():
    from datetime import timedelta

    calls = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
        open_trace_ttl=timedelta(hours=2),
        eviction_interval=timedelta(minutes=5),
    )

    handler.on_chain_start({"name": "first"}, "one", run_id="first")
    _age_idle_trace(handler, "first", hours=3)
    handler.on_chain_start({"name": "second"}, "two", run_id="second")

    assert "first" in handler._traces
    assert "first" in handler._runs
    assert calls == []

    handler._last_eviction = None
    handler.on_chain_start({"name": "third"}, "three", run_id="third")

    assert "first" not in handler._traces
    assert "first" not in handler._runs
    assert "second" in handler._traces
    assert len(calls) == 1
    assert calls[0]["body"]["trace"]["name"] == "first"

    _age_idle_trace(handler, "second", hours=3)
    handler.on_chain_start({"name": "fourth"}, "four", run_id="fourth")
    assert "second" in handler._traces
    assert len(calls) == 1


def test_open_trace_ttl_none_disables_eviction():
    from datetime import timedelta

    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport([]),
        open_trace_ttl=None,
        eviction_interval=timedelta(0),
    )
    handler.on_chain_start({"name": "open"}, "hi", run_id="open-1")
    _age_idle_trace(handler, "open-1", hours=24 * 7)
    handler.on_chain_start({"name": "later"}, "bye", run_id="later-1")
    assert set(handler._traces) == {"open-1", "later-1"}
    assert set(handler._runs) == {"open-1", "later-1"}


def test_standalone_llm_start_evicts_stale_owned_traces():
    from datetime import timedelta

    calls = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
        open_trace_ttl=timedelta(hours=2),
        eviction_interval=timedelta(0),
    )
    handler.on_llm_start({"name": "ChatOpenAI"}, ["stale"], run_id="llm-stale")
    _age_idle_trace(handler, "llm-stale", hours=3)
    handler.on_tool_start({"name": "lookup"}, "q", run_id="tool-fresh")

    assert "llm-stale" not in handler._traces
    assert "llm-stale" not in handler._runs
    assert "tool-fresh" in handler._traces
    assert calls[0]["body"]["trace"]["name"] == "ChatOpenAI"
    assert calls[0]["body"]["trace"]["input"] == "stale"


def test_chat_model_and_retriever_starts_also_sweep():
    from datetime import timedelta

    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport([]),
        open_trace_ttl=timedelta(hours=2),
        eviction_interval=timedelta(0),
    )
    handler.on_chat_model_start(
        {"name": "old-chat"},
        [[{"type": "human", "content": "hi"}]],
        run_id="chat-stale",
    )
    _age_idle_trace(handler, "chat-stale", hours=3)
    handler.on_retriever_start({"name": "retriever"}, "q", run_id="retriever-1")
    assert "chat-stale" not in handler._traces
    assert "retriever-1" in handler._traces


def test_long_running_trace_with_recent_child_end_is_not_evicted():
    from datetime import timedelta

    calls = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
        open_trace_ttl=timedelta(hours=2),
        eviction_interval=timedelta(0),
    )
    handler.on_chain_start({"name": "long-agent"}, "hi", run_id="long-1")
    handler.on_llm_start(
        {"name": "ChatOpenAI"},
        ["hi"],
        run_id="llm-1",
        parent_run_id="long-1",
    )
    handler.on_llm_end({"generations": [[{"text": "still going"}]]}, run_id="llm-1")
    handler._traces["long-1"].opened_at = (
        handler._traces["long-1"].opened_at - timedelta(hours=3)
    )
    handler._runs["long-1"].started_at = handler._traces["long-1"].opened_at

    handler.on_chain_start({"name": "other"}, "later", run_id="other-1")
    assert "long-1" in handler._traces
    assert "long-1" in handler._runs
    assert calls == []


def test_long_running_trace_with_open_child_is_not_evicted():
    from datetime import timedelta

    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport([]),
        open_trace_ttl=timedelta(hours=2),
        eviction_interval=timedelta(0),
    )
    handler.on_chain_start({"name": "long-agent"}, "hi", run_id="long-1")
    handler.on_llm_start(
        {"name": "ChatOpenAI"},
        ["hi"],
        run_id="llm-open",
        parent_run_id="long-1",
    )
    handler._traces["long-1"].opened_at = (
        handler._traces["long-1"].opened_at - timedelta(hours=3)
    )
    handler._runs["long-1"].started_at = handler._traces["long-1"].opened_at

    handler.on_chain_start({"name": "other"}, "later", run_id="other-1")
    assert "long-1" in handler._traces
    assert "llm-open" in handler._runs


def _thread_recording_handler():
    send_threads = []
    calls = []
    record = make_transport(calls)

    def transport(url, headers, body):
        send_threads.append(threading.get_ident())
        return record(url, headers, body)

    handler = langchain(api_key="key", project_id=PROJECT_ID, transport=transport)
    return handler, send_threads


def test_langchain_delivers_inline_without_a_running_loop():
    handler, send_threads = _thread_recording_handler()
    handler.on_chain_start({"name": "support-agent"}, "hi", run_id="chain-1")
    handler.on_chain_end("done", run_id="chain-1")

    assert send_threads == [threading.get_ident()]


async def test_langchain_delivers_off_a_running_loop():
    # A sync invoke() inside a running loop calls the handler on the loop thread.
    handler, send_threads = _thread_recording_handler()
    handler.on_chain_start({"name": "support-agent"}, "hi", run_id="chain-1")
    handler.on_chain_end("done", run_id="chain-1")
    handler.flush()

    assert len(send_threads) == 1
    assert send_threads[0] != threading.get_ident()


async def test_langchain_aflush_sends_open_traces_once_off_the_loop():
    handler, send_threads = _thread_recording_handler()
    handler.on_chain_start({"name": "support-agent"}, "hi", run_id="chain-1")
    await handler.aflush()
    await handler.aflush()

    assert len(send_threads) == 1
    assert send_threads[0] != threading.get_ident()


def test_langchain_reads_lemma_base_url_when_no_base_url_is_given(monkeypatch):
    monkeypatch.setenv("LEMMA_BASE_URL", "https://dev.api.example.test")
    handler = langchain(api_key="key", project_id=PROJECT_ID)
    assert handler.lemma.base_url == "https://dev.api.example.test"


def test_shared_handler_keeps_traces_whole_under_concurrent_callbacks():
    calls, errors = [], []
    handler = langchain(api_key="key", project_id=PROJECT_ID, transport=make_transport(calls))

    def run_turns(worker):
        for turn in range(50):
            root, tool = f"root-{worker}-{turn}", f"tool-{worker}-{turn}"
            try:
                handler.on_chain_start({"name": "support-agent"}, "hi", run_id=root)
                handler.on_tool_start(
                    {"name": "lookup"}, "1843", run_id=tool, parent_run_id=root
                )
                handler.on_tool_end("shipped", run_id=tool)
                handler.on_chain_end({"output": "ok"}, run_id=root)
            except Exception as error:
                errors.append(error)

    # A thread switch every microsecond lands inside the handler's dict
    # iterations, which the default 5 ms interval reaches only rarely.
    switch_interval = sys.getswitchinterval()
    sys.setswitchinterval(1e-6)
    try:
        workers = [
            threading.Thread(target=run_turns, args=(n,), daemon=True) for n in range(8)
        ]
        for worker in workers:
            worker.start()
        for worker in workers:
            worker.join(timeout=10)
    finally:
        sys.setswitchinterval(switch_interval)

    assert not any(worker.is_alive() for worker in workers)
    assert errors == []
    assert len(calls) == 8 * 50
    assert all(
        [span["name"] for span in call["body"]["trace"]["spans"]] == ["lookup"]
        for call in calls
    )


def test_deep_copies_of_the_handler_share_its_state():
    handler = langchain(api_key="key", project_id=PROJECT_ID, transport=make_transport([]))

    assert copy.deepcopy(handler) is handler
    assert copy.copy(handler) is handler


def test_a_callback_that_raises_still_delivers_the_traces_it_finished():
    calls = []

    def include_span(name):
        if name == "boom":
            raise ValueError("boom")
        return True

    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
        open_trace_ttl=timedelta(hours=2),
        eviction_interval=timedelta(0),
        include_span=include_span,
    )
    handler.on_chain_start({"name": "stale"}, "hi", run_id="stale")
    handler.on_chain_start({"name": "live"}, "hi", run_id="live")
    _age_idle_trace(handler, "stale", hours=3)

    # The sweep finalizes the stale trace before ``include_span`` raises.
    with pytest.raises(ValueError, match="boom"):
        handler.on_chain_start({"name": "boom"}, "hi", run_id="c", parent_run_id="live")

    assert [call["body"]["trace"]["name"] for call in calls] == ["stale"]


def test_shutdown_keeps_a_run_opened_while_it_waits_for_deliveries(monkeypatch):
    calls = []
    handler = langchain(api_key="key", project_id=PROJECT_ID, transport=make_transport(calls))
    monkeypatch.setattr(
        off_loop,
        "wait_pending",
        lambda: handler.on_chain_start({"name": "late"}, "hi", run_id="late"),
    )

    handler.shutdown()
    handler.on_chain_end({"output": "ok"}, run_id="late")

    assert [call["body"]["trace"]["name"] for call in calls] == ["late"]


def test_a_delivery_does_not_block_other_threads_callbacks():
    sending, release = threading.Event(), threading.Event()

    def transport(_url, _headers, _body):
        sending.set()
        release.wait()
        return 201, "{}"

    handler = langchain(api_key="key", project_id=PROJECT_ID, transport=transport)

    def finish_a_trace():
        handler.on_chain_start({"name": "first"}, "hi", run_id="first")
        handler.on_chain_end({"output": "ok"}, run_id="first")

    delivering = threading.Thread(target=finish_a_trace, daemon=True)
    delivering.start()
    try:
        assert sending.wait(timeout=5)
        other = threading.Thread(
            target=handler.on_chain_start,
            args=({"name": "second"}, "hi"),
            kwargs={"run_id": "second"},
            daemon=True,
        )
        other.start()
        other.join(timeout=2)
        callback_finished_during_delivery = not other.is_alive()
    finally:
        release.set()
    delivering.join(timeout=10)
    other.join(timeout=10)

    assert callback_finished_during_delivery
    assert not delivering.is_alive() and not other.is_alive()


def test_a_callback_reentered_on_its_thread_delivers_after_the_lock_is_released():
    calls, lock_free_while_sending = [], []

    def lock_is_free():
        acquired = handler._lock.acquire(timeout=1)
        if acquired:
            handler._lock.release()
        return acquired

    def transport(_url, _headers, body):
        prober = threading.Thread(
            target=lambda: lock_free_while_sending.append(lock_is_free()), daemon=True
        )
        prober.start()
        prober.join(timeout=5)
        calls.append(json.loads(body.decode()))
        return 201, "{}"

    def include_span(name):
        # Stands in for the cycle collector closing an abandoned stream
        # generator while this thread holds the lock.
        if name == "reenter":
            handler.on_chain_end({"output": "ok"}, run_id="first")
        return True

    handler = langchain(
        api_key="key", project_id=PROJECT_ID, transport=transport, include_span=include_span
    )
    handler.on_chain_start({"name": "first"}, "hi", run_id="first")
    handler.on_chain_start({"name": "live"}, "hi", run_id="live")
    reentering = threading.Thread(
        target=handler.on_chain_start,
        args=({"name": "reenter"}, "hi"),
        kwargs={"run_id": "child", "parent_run_id": "live"},
        daemon=True,
    )
    reentering.start()
    reentering.join(timeout=10)

    assert not reentering.is_alive()
    assert [call["trace"]["name"] for call in calls] == ["first"]
    assert lock_free_while_sending == [True]


def test_langchain_records_tool_call_id_from_kwarg_metadata_output_and_error():
    calls = []
    handler = langchain(
        api_key="key",
        project_id=PROJECT_ID,
        transport=make_transport(calls),
    )

    handler.on_chain_start({"name": "AgentExecutor"}, {"input": "hi"}, run_id="chain-1")

    handler.on_tool_start(
        {"name": "lookup"},
        '{"id": 1}',
        run_id="tool-direct",
        parent_run_id="chain-1",
        tool_call_id="call_py_direct",
    )
    handler.on_tool_end("ok", run_id="tool-direct")

    handler.on_tool_start(
        {"name": "meta_tool"},
        '{"id": 2}',
        run_id="tool-meta",
        parent_run_id="chain-1",
        metadata={"tool_call_id": "call_py_meta"},
    )
    handler.on_tool_end("ok", run_id="tool-meta")

    handler.on_tool_start(
        {"name": "output_tool"},
        '{"id": 3}',
        run_id="tool-output",
        parent_run_id="chain-1",
    )
    handler.on_tool_end(
        {"content": "result", "tool_call_id": "call_py_output"},
        run_id="tool-output",
    )

    handler.on_tool_start(
        {"name": "error_tool"},
        "{}",
        run_id="tool-err",
        parent_run_id="chain-1",
    )
    handler.on_tool_error(
        RuntimeError("boom"),
        run_id="tool-err",
        tool_call_id="call_py_err",
    )

    handler.on_tool_start(
        {"name": "blank_tool"},
        "{}",
        run_id="tool-blank",
        parent_run_id="chain-1",
        tool_call_id="   ",
    )
    handler.on_tool_end("ok", run_id="tool-blank")

    handler.on_chain_end({"output": "done"}, run_id="chain-1")
    handler.flush()

    spans = {span["name"]: span for span in calls[0]["body"]["trace"]["spans"]}
    assert spans["lookup"]["tool_call_id"] == "call_py_direct"
    assert spans["meta_tool"]["tool_call_id"] == "call_py_meta"
    assert spans["output_tool"]["tool_call_id"] == "call_py_output"
    assert spans["error_tool"]["tool_call_id"] == "call_py_err"
    assert "tool_call_id" not in spans["blank_tool"]

