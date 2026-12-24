// Plugins delegate delivery to the SDK. Match versioned trace paths even
// when a host or gateway prefix precedes the version segment.
export const versionedTraceEndpoint = /\/v\d+\/traces\b/;
