/**
 * What Ultra needs to know about a project before a run starts. The rest has
 * entry points of its own: `./engine` (the event log and its loop), `./policy`
 * (what happens next, pure) and `./node` (files, processes, git).
 */

export * from './gates.js';
