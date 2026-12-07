/**
 * The shim's diagnostics. Every message is about code calling the old API, so
 * it goes to developers, not users: one channel
 * (`module.annotations-legacy:<deprecated|unsupported|perf>`), each distinct
 * message once, and a bounded set of remembered keys so a hot loop over an
 * unsupported member cannot grow memory.
 */
import {SHIM_ID} from "./env";

const MAX_KEYS = 500;

export type LogKind = "deprecated" | "unsupported" | "perf";

export class LegacyLog {
    private readonly _seen = new Set<string>();
    private _suppressed = false;
    /** When false, deprecation notices go to `debug` instead of `info`. */
    loudDeprecations = true;
    /** Everything emitted (tests read it). */
    readonly records: {kind: LogKind; key: string; message: string}[] = [];

    private _channel(kind: LogKind): any {
        const factory = (globalThis as any).APPLICATION_CONTEXT?.log;
        try {
            return typeof factory === "function" ? factory(`module.${SHIM_ID}:${kind}`) : null;
        } catch {
            return null;
        }
    }

    /** Log once per `key`. Returns true when this call logged. */
    once(kind: LogKind, key: string, message: string): boolean {
        const k = `${kind}:${key}`;
        if (this._seen.has(k)) return false;
        if (this._seen.size >= MAX_KEYS) {
            if (!this._suppressed) {
                this._suppressed = true;
                this._emit("perf", "suppressed", `[${SHIM_ID}] further legacy API messages are suppressed (${MAX_KEYS} distinct already logged).`);
            }
            return false;
        }
        this._seen.add(k);
        this._emit(kind, key, message);
        return true;
    }

    deprecated(api: string, replacement: string) {
        this.once("deprecated", api, `[${SHIM_ID}] ${api} is the fabric engine's API, served by the WebGL engine through a compatibility layer. Use ${replacement}.`);
    }

    unsupported(api: string, detail = "") {
        this.once("unsupported", api, `[${SHIM_ID}] ${api} is not available with the WebGL annotation engine${detail ? `: ${detail}` : "."}`);
    }

    perf(api: string, detail: string) {
        this.once("perf", api, `[${SHIM_ID}] ${api}: ${detail}`);
    }

    private _emit(kind: LogKind, key: string, message: string) {
        this.records.push({kind, key, message});
        if (this.records.length > MAX_KEYS + 10) this.records.shift();
        const ch = this._channel(kind);
        const level = kind === "deprecated" ? (this.loudDeprecations ? "info" : "debug") : "warn";
        if (ch && typeof ch[level] === "function") ch[level](message);
        else if (kind !== "deprecated" || this.loudDeprecations) (console as any)[level === "debug" ? "debug" : level === "info" ? "info" : "warn"](message);
    }
}

export const LOG = new LegacyLog();
