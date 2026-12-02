module github.com/uselemma/lemma/examples/go/direct-sdk

go 1.21

require github.com/uselemma/lemma/packages/go/tracing v0.1.1

// Use the client in this repository. A standalone app has no replace line.
replace github.com/uselemma/lemma/packages/go/tracing => ../../../packages/go/tracing
