package lemma

// Version is the module version this client reports in its User-Agent.
// It matches the release tag packages/go/tracing/v<Version>; a test fails
// when the two formats drift from "<name>/<semver>".
const Version = "0.2.0"

// sdkName is the product token in the User-Agent. Lemma reads the header as
// exactly "<name>/<semver>".
const sdkName = "uselemma-tracing-go"

const defaultUserAgent = sdkName + "/" + Version
