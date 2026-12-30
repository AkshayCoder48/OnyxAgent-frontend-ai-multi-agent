/**
 * Re-export shim for the context-guard test — importing the runtime pulls a
 * large client module graph; this module proves the graph still resolves
 * with the compaction engine removed (no dangling imports).
 */
export { isAutomaticCompactionAllowed } from "./context-guard";
export { WORKLOG_PATH } from "../worklog";
