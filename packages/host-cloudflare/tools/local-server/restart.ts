// The local server's waits, apart from its Node code, so the release suite,
// which also runs in the Workers pool, can derive its own limits from them.

/** How long the local server may take to say it is ready, a first start of the runtime included. */
export const READY_MS = 120_000;
/** How long an end waits for Wrangler to exit after it is asked to, before the group is ended whole. */
export const END_MS = 10_000;
/** The longest one server's end and the next one's start may take together, as the update run's update does them. */
export const LONGEST_RESTART_MS: number = END_MS + READY_MS;
