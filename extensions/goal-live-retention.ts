import { asRecord } from "./goal-record.ts";
import { identityOf, snapshotMessage, unchanged, type Snapshot } from "./goal-message-snapshot.ts";

/**
 * Prefix-stable retention for one request-only goal block.
 *
 * The context hook appends live goal state to every provider request without
 * persisting it. When the next request arrives, the completed assistant turn
 * occupies the position where the previous block sat, so request N would no
 * longer be a prefix of request N+1 and implicit prompt caches (OpenAI
 * Responses / Chat Completions, which carry no explicit marker) freeze at the
 * first injection point.
 *
 * This module keeps one block at one position for the whole agent run: the block
 * is re-inserted verbatim at its recorded anchor (before any trailing transient
 * extension notes when it was emitted) and the preceding history is verified
 * unchanged, so every later request of the run is a literal prefix extension of
 * the earlier one. Tool loops, idle re-requests and multi-turn work inside one
 * run therefore add nothing to the block and reuse the whole cached prefix.
 *
 * One block, one position. The block carries the goal policy, the task list and
 * the per-turn pointer together, so there is exactly one `[PI GOAL ...]` message
 * in the request and nothing in history can contradict it. The trade is that the
 * block's content is frozen for the run: the model sees the state as it was when
 * the run started, refreshed at the next run boundary. A change of scope (a
 * different goal, or a changed objective, contract or sisyphus mode), a one-shot
 * steering message, a finished task, any history rewrite before the block
 * (compaction, resume, session-tree moves, filter changes, middle-message edits),
 * an unsafe insertion point or a new run drops the retained copy and re-anchors
 * at the tail.
 *
 * History verification is incremental: every message is copied once, when it is
 * first seen, and later requests only compare the copy with the current message.
 * Long strings are kept as a length and a hash so big tool results are not held
 * twice.
 */

export const LIVE_CONTEXT_TYPE = "pi-goal-live-context";

/** A request-only block message. Never persisted; the hook replays it per request. */
export interface LiveMessage {
	role: "custom";
	customType: typeof LIVE_CONTEXT_TYPE;
	content: string;
	display: false;
	timestamp: 0;
}

/**
 * Upper bound on tracked sessions (parent plus isolated runs). Evicting the
 * least-recently-used identity only costs that session one re-anchor.
 */
export const MAX_TRACKED_SESSIONS = 16;

/**
 * Retired: earlier releases re-anchored a pinned block every N requests. One
 * replaced block has nothing to re-anchor, so the setting is ignored; the export
 * stays so archived gates that compare against a released tree still link.
 */
export const MAX_STATE_REANCHOR_REQUESTS = 0;

export interface FreshLiveBlock {
	/** The complete request-only block: policy text, task list and pointer. */
	state: string;
	/** The focused task, so the hook can drop a block whose task just finished. */
	taskId?: string | undefined;
	/** What the block is about. A different scope starts the retained prefix over. */
	scope: string;
	/**
	 * True when the block carries something the model must act on now (a one-shot
	 * warning). The content is otherwise frozen for the run, so a steering note
	 * would be invisible without this.
	 */
	reanchor?: boolean | undefined;
}

interface RetainedBlock {
	anchorIndex: number;
	/** The message the block follows, as it was when the block was added. */
	anchorSnapshot: Snapshot | null;
	/** Who the message the block follows is (see `identityOf`). */
	anchorIdentity: string;
	state: string;
	taskId: string | undefined;
	scope: string;
}

interface SessionRetention {
	retained: RetainedBlock | undefined;
	/** Every base message as it was at the last apply; any earlier rewrite resets. */
	baseSnapshots: Array<Snapshot | null>;
	/** Who each base message is, parallel to `baseSnapshots`. */
	baseIdentities: string[];
}

/** More changed post-anchor messages than this in one request look like a rewrite, not an added note. */
const MAX_EDITED_MESSAGES = 2;

/** A short name for a message in a restart note: its role, or its custom type. */
function messageLabel(message: unknown): string {
	const record = asRecord(message);
	const role = typeof record?.role === "string" ? record.role : "message";
	return typeof record?.customType === "string" ? `${role} ${record.customType}` : role;
}

/**
 * Tool results must stay adjacent to the call they answer, so a retained block
 * may never be inserted directly before one. Covers the Pi session role
 * (`toolResult`), the provider wire role (`tool`, as seen by marker
 * relocation), and result-bearing content blocks in either vocabulary — the
 * call side needs no guard since inserting before a call keeps the pair
 * adjacent.
 */
function splitsToolBatch(next: unknown): boolean {
	const record = asRecord(next);
	const role = record?.role;
	if (role === "toolResult" || role === "tool") return true;
	const content = record?.content;
	if (Array.isArray(content)) {
		for (const block of content) {
			const entry = asRecord(block);
			if (!entry) continue;
			const type = typeof entry.type === "string" ? entry.type : "";
			if (type === "tool_result" || type === "toolResult") return true;
			if ("toolCallId" in entry || "toolUseId" in entry) return true;
		}
	}
	return false;
}

function makeLiveMessage(content: string): LiveMessage {
	return {
		role: "custom",
		customType: LIVE_CONTEXT_TYPE,
		content,
		display: false,
		timestamp: 0,
	};
}

export interface LiveRetentionContext {
	sessionManager?: { getSessionId?: () => string | undefined } | undefined;
	model?: { provider?: string; id?: string } | undefined;
}

export class LiveTailRetention {
	private readonly sessions = new Map<string, SessionRetention>();
	private readonly managerNumbers = new WeakMap<object, number>();
	private managersSeen = 0;
	private requests = 0;
	private restarts = 0;
	private lastRestart: { why: string; request: number } | undefined;

	private sessionIdFor(ctx?: LiveRetentionContext): string | undefined {
		const manager = ctx?.sessionManager;
		// A host that gives no session id still gives the same manager object for
		// the whole session, so use that rather than retaining nothing.
		if (!manager || typeof manager !== "object") return undefined;
		const id = manager.getSessionId?.();
		if (id) return id;
		let number = this.managerNumbers.get(manager);
		if (number === undefined) this.managerNumbers.set(manager, number = ++this.managersSeen);
		return `manager-${number}`;
	}

	/** Per-conversation, per-model retention key shared across hooks and commands. */
	sessionKeyFor(ctx?: LiveRetentionContext): string {
		const id = this.sessionIdFor(ctx);
		return id ? JSON.stringify([id, ctx?.model?.provider, ctx?.model?.id]) : "unidentified";
	}

	/** The start of every key of one conversation, whatever model it is using. */
	sessionPrefixFor(ctx?: LiveRetentionContext): string | undefined {
		const id = this.sessionIdFor(ctx);
		return id ? `${JSON.stringify([id]).slice(0, -1)},` : undefined;
	}

	apply<T>(sessionKey: string, base: readonly T[], fresh: FreshLiveBlock | null): { messages: Array<T | LiveMessage>; transientContents: string[]; stableLength: number } {
		if (fresh === null) {
			this.sessions.delete(sessionKey);
			return { messages: [...base], transientContents: [], stableLength: base.length };
		}
		this.requests++;
		let session = this.sessions.get(sessionKey);
		// Map order is insertion order, so move a session to the end each time it is
		// used. Otherwise the busiest session is the oldest one and gets evicted first.
		if (session) {
			this.sessions.delete(sessionKey);
			this.sessions.set(sessionKey, session);
		} else {
			session = { retained: undefined, baseSnapshots: [], baseIdentities: [] };
			if (this.sessions.size >= MAX_TRACKED_SESSIONS) {
				const oldest = this.sessions.keys().next();
				if (!oldest.done) this.sessions.delete(oldest.value);
			}
			this.sessions.set(sessionKey, session);
		}
		const reset = (why: string) => {
			// The very first request has nothing to drop, so it is not a restart.
			if (session!.retained !== undefined) this.noteReset(why);
			session!.retained = undefined;
			session!.baseSnapshots = [];
			session!.baseIdentities = [];
		};
		// A different goal, a different lifecycle state, or a changed objective,
		// contract or style shares nothing with the earlier block, so start over:
		// with one block there is no earlier copy to supersede, and keeping the old
		// one would put a contradicting state in front of the model.
		if (session.retained !== undefined && session.retained.scope !== fresh.scope) reset("the goal or its scope changed");
		// A block anchored while history was empty would linger at the head once
		// real history arrives. Reset once so the block anchors at the tail.
		if (session.retained !== undefined && session.retained.anchorIndex === 0 && base.length > 0) reset("the block was anchored before any history existed");
		// Another extension may add a message with no timestamp to the end of
		// every request and drop it from the next one (findings, reminders). When
		// only such trailing notes differ or shrink, drop their stale snapshots
		// and keep the retained block where it is.
		const onlyNotesFrom = (index: number) =>
			session!.baseIdentities.slice(0, index).some(identity => identity !== "")
			&& session!.baseIdentities.slice(index).every(identity => identity === "");
		const trimNotesFrom = (index: number) => {
			if (session!.retained && session!.retained.anchorIndex > index) {
				session!.retained.anchorIndex = index;
				session!.retained.anchorSnapshot = index > 0 ? session!.baseSnapshots[index - 1] ?? null : null;
				session!.retained.anchorIdentity = index > 0 ? session!.baseIdentities[index - 1] ?? "" : "";
			}
			session!.baseSnapshots.length = index;
			session!.baseIdentities.length = index;
		};
		// Any rewrite earlier than the anchor — middle-message edits, filter
		// changes, checkpoint normalization — breaks the prefix even when the
		// trailing message is identical, so verify the whole preceding history.
		// Pi hands every request a fresh copy of the messages, and extensions may
		// edit them, so the check compares content with what was seen last time.
		// Comparing is much cheaper than hashing every message on every request.
		if (session.baseSnapshots.length > base.length) {
			let common = 0;
			while (common < base.length && unchanged(session.baseSnapshots[common] ?? null, base[common])) common++;
			if (common > 0 && onlyNotesFrom(common)) trimNotesFrom(common);
			else reset("the history got shorter (compaction or a branch change)");
		} else {
			let edited = 0;
			for (let i = 0; i < session.baseSnapshots.length; i++) {
				if (unchanged(session.baseSnapshots[i] ?? null, base[i])) continue;
				if (i > 0 && onlyNotesFrom(i)) {
					trimNotesFrom(i);
					break;
				}
				const identity = identityOf(base[i]);
				// Only tolerate small edits by another extension at or after the block;
				// edits before the anchor already broke the prefix and require a reset.
				if (
					session.retained !== undefined
					&& i >= session.retained.anchorIndex
					&& identity !== ""
					&& identity === session.baseIdentities[i]
					&& ++edited <= MAX_EDITED_MESSAGES
				) {
					session.baseSnapshots[i] = snapshotMessage(base[i]);
					continue;
				}
				reset(`message ${i + 1} of the history changed after it was sent (${messageLabel(base[i])})`);
				break;
			}
		}
		// The verified history keeps its snapshots; only new messages are copied.
		const snapshots = session.baseSnapshots;
		const identities = session.baseIdentities;
		for (let i = snapshots.length; i < base.length; i++) {
			snapshots.push(snapshotMessage(base[i]));
			identities.push(identityOf(base[i]));
		}
		// An unsafe anchor invalidates the replay: a block inserted before a tool
		// result would break the call/answer pairing, and an anchor whose preceding
		// message changed would sit somewhere the cache cannot follow.
		const retained = session.retained;
		if (retained !== undefined) {
			if (retained.anchorIndex > base.length) reset("the retained block lost its place in the history");
			else if (retained.anchorIndex > 0 && !unchanged(retained.anchorSnapshot, base[retained.anchorIndex - 1])) reset("the message before the retained block changed");
			else if (splitsToolBatch(base[retained.anchorIndex])) reset("the retained block would split a tool-call batch");
		}
		// One-shot steering packed into the block would stay invisible while the
		// block is frozen, so it re-anchors instead.
		if (fresh.reanchor === true) reset("a one-shot note requested a refresh");
		// New blocks go before trailing timestamp-less extension notes so the next
		// request still starts with them once those notes are dropped or replaced.
		let notes = 0;
		if (identities.some(identity => identity !== "")) {
			while (notes < base.length - 1 && identities[base.length - 1 - notes] === "") notes++;
		}
		// Pin the block at the tail (ahead of any trailing transient notes). Inside
		// the run every later request is a literal extension of this one; the next
		// run re-anchors with fresh state.
		if (session.retained === undefined) {
			const anchorIndex = base.length - notes;
			session.retained = {
				anchorIndex,
				anchorSnapshot: anchorIndex > 0 ? snapshots[anchorIndex - 1] ?? null : null,
				anchorIdentity: anchorIndex > 0 ? identities[anchorIndex - 1] ?? "" : "",
				state: fresh.state,
				taskId: fresh.taskId,
				scope: fresh.scope,
			};
		}
		const kept = session.retained!;
		const messages: Array<T | LiveMessage> = [...base];
		messages.splice(kept.anchorIndex, 0, makeLiveMessage(kept.state));
		// Trailing transient notes (when present) sit after the stable prefix.
		return { messages, transientContents: [kept.state], stableLength: messages.length - notes };
	}

	/** The block replayed for this session, for the explicit-cache marker to skip. */
	contents(sessionKey: string): string[] | undefined {
		const session = this.sessions.get(sessionKey);
		return session?.retained === undefined ? undefined : [session.retained.state];
	}

	taskId(sessionKey: string): string | undefined {
		return this.sessions.get(sessionKey)?.retained?.taskId;
	}

	clear(sessionKey?: string, why?: string): void {
		if (sessionKey === undefined) {
			const hadRetained = why !== undefined && [...this.sessions.values()].some(session => session.retained !== undefined);
			this.sessions.clear();
			if (hadRetained && why !== undefined) this.noteReset(why);
			return;
		}
		const existing = this.sessions.get(sessionKey);
		this.sessions.delete(sessionKey);
		if (why !== undefined && existing?.retained !== undefined) this.noteReset(why);
	}

	/** Forget the sessions whose key matches, and leave every other session in the process alone. */
	clearMatching(matches: (sessionKey: string) => boolean, why?: string): void {
		let hadRetained = false;
		for (const key of [...this.sessions.keys()]) {
			if (!matches(key)) continue;
			if (this.sessions.get(key)?.retained !== undefined) hadRetained = true;
			this.sessions.delete(key);
		}
		if (hadRetained && why !== undefined) this.noteReset(why);
	}

	/** Drop any retained block for this conversation across models so the next request re-anchors. */
	clearConversation(ctx?: LiveRetentionContext, why?: string): void {
		let prefix: string | undefined;
		try { prefix = this.sessionPrefixFor(ctx); } catch { /* stale context: fall back to clearing unidentified */ }
		if (prefix === undefined) {
			this.clear("unidentified", why);
			return;
		}
		this.clearMatching(key => key === "unidentified" || key.startsWith(prefix), why);
	}

	private noteReset(why: string): void {
		this.restarts++;
		this.lastRestart = { why, request: this.requests };
	}

	/**
	 * One line saying whether the goal block was ever dropped and why, for the
	 * verbose status. Each drop moves the cached prefix, so this is the first thing
	 * to look at when the provider reports cache misses.
	 */
	restartInfo(): { count: number; last: string | undefined } {
		return { count: this.restarts, last: this.lastRestart?.why };
	}

	restartNote(): string | undefined {
		if (!this.lastRestart) return this.requests > 0 ? `Goal blocks kept in place for all ${this.requests} requests` : undefined;
		return `Goal blocks restarted ${this.restarts} time${this.restarts === 1 ? "" : "s"} in ${this.requests} requests; last on request ${this.lastRestart.request}: ${this.lastRestart.why}`;
	}
}

const SHARED = Symbol.for("pi-goal-x.liveRetention");
/** Bump when the retained state changes shape, so a reload never reads an older one. */
const SHARED_VERSION = 3;

/**
 * One retention for the whole process. Pi loads the extension again on /reload,
 * which would start with nothing and send the next request without the block the
 * last one carried: a full cache miss for an unchanged conversation. The history
 * check still catches any real change, so reusing the old state is safe.
 */
export function sharedLiveRetention(): LiveTailRetention {
	const holder = globalThis as unknown as Record<symbol, { version: number; retention: LiveTailRetention } | undefined>;
	let shared = holder[SHARED];
	if (!shared || shared.version !== SHARED_VERSION) holder[SHARED] = shared = { version: SHARED_VERSION, retention: new LiveTailRetention() };
	return shared.retention;
}
