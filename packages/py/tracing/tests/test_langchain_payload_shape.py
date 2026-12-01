"""What LangGraph node spans carry once their state is encoded."""

from __future__ import annotations

from langchain_core.messages import AIMessage, HumanMessage
from langgraph.graph import END, START, MessagesState, StateGraph

from helpers import PROJECT_ID, make_transport
from uselemma_tracing import Lemma, langgraph


def test_langgraph_node_spans_carry_message_roles():
    calls = []
    lemma = Lemma(api_key="key", project_id=PROJECT_ID, transport=make_transport(calls))

    def respond(_state: MessagesState):
        return {"messages": [AIMessage(content="It ships Friday.")]}

    graph = (
        StateGraph(MessagesState)
        .add_node("respond", respond)
        .add_edge(START, "respond")
        .add_edge("respond", END)
        .compile()
    )
    graph.invoke(
        {"messages": [HumanMessage(content="When does order 1843 ship?")]},
        {"callbacks": [langgraph(lemma=lemma)]},
    )

    (node,) = [s for s in calls[0]["body"]["trace"]["spans"] if s["name"] == "respond"]
    assert [(m["role"], m["content"]) for m in node["input"]["messages"]] == [
        ("user", "When does order 1843 ship?")
    ]
    assert [(m["role"], m["content"]) for m in node["output"]["messages"]] == [
        ("assistant", "It ships Friday.")
    ]
