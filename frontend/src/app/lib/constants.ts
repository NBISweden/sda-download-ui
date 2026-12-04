// We currently cap the maximum number of files that can be requested in one TAR to
// keep the request line limit <8KB and to avoid DoS risks. This can be relaxed in the
// future if we implement a more robust request format (e.g. POST with JSON body).
export const MAX_TAR_SELECTION = 200;

// Longest `sel` the TAR route accepts: keeps the request line under nginx's 8 KB limit.
export const MAX_SEL_LENGTH = 8000;

// Re-encrypted Crypt4GH header length without a data edit list: 16-byte preamble
// + one 108-byte packet. The TAR is laid out with it before any header is fetched.
export const C4GH_HEADER_LEN = 124;

// Header requests kept in flight while streaming a TAR: hides per-file latency
// for many small files without flooding the backend's re-encryption service.
export const HEADER_PREFETCH = 16;
