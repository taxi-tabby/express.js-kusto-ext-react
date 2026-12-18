// jest-environment-jsdom 30 does not expose Node's TextEncoder / TextDecoder, which
// react-router 7 needs at import time. Browsers (and Node) have them, so provide Node's.
import { TextDecoder, TextEncoder } from 'util';

const g = globalThis as Record<string, unknown>;
if (typeof g.TextEncoder === 'undefined') g.TextEncoder = TextEncoder;
if (typeof g.TextDecoder === 'undefined') g.TextDecoder = TextDecoder;
