import {icon, iconButton, tags, toast} from "./env";
import type {GLLayer, Host} from "./env";

const {div, span, textarea, button} = tags;

type Comment = AnnotationsGL.AnnotationComment;

/** How the window remembers being open: always open, one switch, or per annotation. */
export type ClosedMethod = "none" | "global" | "individual";

export interface ThreadEntry {
    comment: Comment;
    /** A stand-in for a root that was removed (or never arrived) but still has replies. */
    placeholder: boolean;
    replies: Comment[];
}

/**
 * Comments → threads: roots oldest first, each with its live replies. A removed
 * comment disappears unless replies hang on it; then a placeholder keeps the
 * conversation readable. Replies to a comment that is not there at all are
 * kept under a placeholder too, rather than dropped.
 */
export function buildThreads(comments: readonly Comment[] | undefined): ThreadEntry[] {
    const list = Array.isArray(comments) ? comments : [];
    const at = (c: Comment) => { const t = new Date(c.createdAt ?? 0).getTime(); return Number.isNaN(t) ? 0 : t; };
    const replies = new Map<string, Comment[]>();
    for (const c of list) {
        if (c.replyTo === undefined || c.removed) continue;
        replies.set(c.replyTo, [...(replies.get(c.replyTo) ?? []), c]);
    }
    const out: ThreadEntry[] = [];
    const seen = new Set<string>();
    for (const c of list) {
        if (c.replyTo !== undefined) continue;
        seen.add(c.id);
        const own = (replies.get(c.id) ?? []).sort((a, b) => at(a) - at(b));
        if (c.removed && !own.length) continue;
        out.push({comment: c, placeholder: !!c.removed, replies: own});
    }
    for (const [parent, own] of replies) {
        if (seen.has(parent)) continue;
        own.sort((a, b) => at(a) - at(b));
        out.push({comment: {id: parent, content: "", createdAt: own[0].createdAt, removed: true}, placeholder: true, replies: own});
    }
    return out.sort((a, b) => at(a.comment) - at(b.comment));
}

/** "just now", "5m ago", … as a translation key and its count. */
export function relativeTime(then: number, now: number): {key: string; count?: number} {
    const s = Math.max(0, Math.floor((now - then) / 1000));
    if (s < 60) return {key: "justNow"};
    const steps: [number, string][] = [[60, "minutesAgo"], [24, "hoursAgo"], [7, "daysAgo"], [4.345, "weeksAgo"], [12, "monthsAgo"]];
    let value = s / 60, key = "minutesAgo";
    for (let i = 0; i < steps.length; i++) {
        key = steps[i][1];
        if (value < steps[i][0]) return {key, count: Math.floor(value)};
        value /= steps[i][0];
    }
    return {key: "yearsAgo", count: Math.floor(value)};
}

/** A stable colour per author, so a thread reads as a conversation. */
export function authorColor(name: string): string {
    let h = 0;
    for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) | 0;
    return `hsl(${Math.abs(h) % 360} 65% 45%)`;
}

const OPEN_KEY = "comments.opened";
const OPEN_BY_ID_KEY = "comments.openedById";
/** Per-annotation open states kept; older ones are forgotten. */
const OPEN_BY_ID_LIMIT = 500;

export interface CommentsOptions {
    closedMethod: ClosedMethod;
    defaultOpened: boolean;
    cache: {get(key: string): unknown; set(key: string, value: unknown): void};
    setOption(key: string, value: unknown): void;
}

/**
 * The floating comments window. It follows the selection: with exactly one
 * annotation selected it shows that annotation's thread, otherwise it steps
 * aside. Whether it opens by itself is the user's choice (`closedMethod`).
 */
export class CommentsWindow {
    private _window: any = null;
    private _list!: HTMLElement;
    private _input!: HTMLTextAreaElement;
    private _target: {layer: GLLayer; id: number} | null = null;
    private _replyTo: string | null = null;
    private _timer = 0;
    private _method: ClosedMethod;

    constructor(private readonly host: Host, private readonly options: CommentsOptions) {
        this._method = options.closedMethod;
        const gl = host.gl;
        const onSelection = (e: any) => this._onSelection(e);
        const onUpdate = (e: any) => {
            if (this._target && e.layer === this._target.layer && e.kind === "meta" && this.isOpen) this._render();
        };
        // The pill's comment button toggles the window; saying `handled` keeps the developer panel shut.
        const onPill = (e: any) => {
            e.handled = true;
            if (!gl.settings.commentsEnabled) return;
            this._target = {layer: e.layer, id: e.id};
            this.toggle();
        };
        const handlers: [string, (e: any) => void][] = [["annotation-selection-changed", onSelection],
            ["annotation-update", onUpdate], ["comments-control-clicked", onPill]];
        for (const [name, fn] of handlers) gl.addHandler(name, fn);
        host.onDispose(() => {
            for (const [name, fn] of handlers) gl.removeHandler(name, fn);
            this._stopTimer();
            this._window?.close?.();
            (globalThis as any).USER_INTERFACE?.AppBar?.Chrome?.unregister?.(this._chromeId);
        });
    }

    private get _chromeId(): string { return `${this.host.id}-comments`; }

    private t(key: string, options?: Record<string, unknown>): string {
        return this.host.t(key, options);
    }

    private _user(): {id: string | number; name?: string} | null {
        const user = (globalThis as any).XOpatUser?.instance?.();
        return user?.id !== undefined && user?.id !== null && user.id !== "" ? {id: user.id, name: user.name} : null;
    }

    get isOpen(): boolean { return !!this._window?.isOpened?.(); }
    get closedMethod(): ClosedMethod { return this._method; }

    setClosedMethod(method: ClosedMethod) {
        this._method = method === "none" || method === "individual" ? method : "global";
        this.options.setOption("commentsClosedMethod", this._method);
    }

    /** Switch comments on or off everywhere: the pill button, the marks on labels and this window. */
    setEnabled(on: boolean) {
        this.host.gl.updateSettings({commentsEnabled: !!on});
        this.options.setOption("commentsEnabled", !!on);
        if (!on) this._close();
        else if (this._target && this._shouldOpen(this._target)) this._open();
    }

    // ------------------------------------------------------------ open state

    private _key(target: {layer: GLLayer; id: number}): string {
        const rec = target.layer.get(target.id);
        // The stored id survives a reload; a runtime id does not, but still serves this session.
        return String(rec?.uid ?? `#${target.id}`);
    }

    private _openStates(): Record<string, boolean> {
        try {
            const raw = this.options.cache.get(OPEN_BY_ID_KEY);
            const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
            return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, boolean> : {};
        } catch {
            return {};
        }
    }

    private _shouldOpen(target: {layer: GLLayer; id: number}): boolean {
        if (!this.host.gl.settings.commentsEnabled) return false;
        if (this._method === "none") return true;
        if (this._method === "global") {
            const v = this.options.cache.get(OPEN_KEY);
            return v === undefined || v === null ? this.options.defaultOpened : v === true || v === "true";
        }
        const state = this._openStates()[this._key(target)];
        return state === undefined ? this.options.defaultOpened : state === true;
    }

    private _remember(open: boolean) {
        if (this._method === "global") this.options.cache.set(OPEN_KEY, open);
        if (this._method !== "individual" || !this._target) return;
        const states = this._openStates();
        const key = this._key(this._target);
        delete states[key];
        states[key] = open;
        const keys = Object.keys(states);
        for (const old of keys.slice(0, Math.max(0, keys.length - OPEN_BY_ID_LIMIT))) delete states[old];
        this.options.cache.set(OPEN_BY_ID_KEY, JSON.stringify(states));
    }

    /** The user's own open/close: remembered according to the chosen method. */
    toggle(open = !this.isOpen) {
        if (open && !this._target) {
            toast(this.t("comments.errors.noSelection"), "info", 2500);
            return;
        }
        if (open) this._open(); else this._close();
        this._remember(open);
    }

    private _onSelection(e: any) {
        const ids: number[] | null = e.ids;
        if (e.count !== 1 || !ids?.length) {
            this._target = null;
            this._close();
            return;
        }
        this._target = {layer: e.layer, id: ids[0]};
        this._replyTo = null;
        if (this._shouldOpen(this._target)) this._open(); else this._close();
    }

    // ------------------------------------------------------------ window

    private _build() {
        this._list = div({class: "flex-1 overflow-y-auto p-4 space-y-4"});
        this._input = textarea({
            rows: "1",
            placeholder: this.t("comments.inputPlaceholder"),
            "aria-label": this.t("comments.inputPlaceholder"),
            class: "textarea textarea-ghost flex-1 min-h-0 h-10 py-2 leading-tight focus:bg-transparent resize-none text-sm focus:outline-none",
            onkeydown: (e: KeyboardEvent) => {
                if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); this._send(); }
            },
        });
        const body = div({class: "w-full h-full relative flex flex-col bg-base-100", style: "min-width:320px;min-height:380px"},
            this._list,
            div({class: "p-3 bg-base-200/50 border-t border-base-300"},
                div({class: "flex items-end gap-2 bg-base-100 p-2 rounded-xl border border-base-300 shadow-sm focus-within:border-primary transition-colors"},
                    this._input,
                    button({type: "button", class: "btn btn-primary btn-sm btn-square h-10 w-10 min-h-0", title: this.t("comments.send"),
                        "aria-label": this.t("comments.send"), onclick: () => this._send()}, icon("ph-paper-plane-tilt")))));
        this._window = new UI.FloatingWindow({
            id: `${this.host.id}-comments`,
            title: this.t("comments.title"),
            width: 360,
            height: 460,
            closable: true,
            // Closing with the window's own button is the user saying "not now".
            onClose: () => { this._stopTimer(); this._remember(false); },
        }, body);
        USER_INTERFACE.addHtml(this._window, this.host.id);
        // A floating window lives outside the view system: enrol it in "hide UI" by hand.
        (globalThis as any).USER_INTERFACE?.AppBar?.Chrome?.register?.(this._chromeId, {
            is: () => this.isOpen,
            on: () => { if (this._target) this._open(); },
            off: () => this._close(),
        });
    }

    private _open() {
        if (!this._window) this._build();
        if (!this.isOpen) this._window.open();
        this._render();
        this._stopTimer();
        // Relative times age while the window is open.
        this._timer = setInterval(() => { if (this.isOpen) this._render(); else this._stopTimer(); }, 30_000) as unknown as number;
    }

    private _close() {
        this._stopTimer();
        if (this.isOpen) this._window.close();
    }

    private _stopTimer() {
        if (this._timer) clearInterval(this._timer);
        this._timer = 0;
    }

    // ------------------------------------------------------------ rendering

    private _render() {
        const target = this._target;
        if (!this._window || !target) return;
        const user = this._user();
        this._input.disabled = !user;
        this._input.placeholder = user ? (this._replyTo ? this.t("comments.replyPlaceholder") : this.t("comments.inputPlaceholder")) : this.t("comments.errors.notLoggedIn");
        const threads = buildThreads(target.layer.get(target.id)?.comments);
        if (!threads.length) {
            this._list.replaceChildren(div({class: "text-sm opacity-60 text-center py-6"}, this.t("comments.empty")));
            return;
        }
        const now = Date.now();
        const nodes: Node[] = [];
        for (const thread of threads) {
            nodes.push(this._comment(thread.comment, thread.placeholder, false, user, now));
            for (const reply of thread.replies) nodes.push(this._comment(reply, false, true, user, now));
        }
        this._list.replaceChildren(...nodes);
    }

    private _comment(c: Comment, placeholder: boolean, isReply: boolean, user: {id: string | number} | null, now: number): HTMLElement {
        const name = c.author?.name ?? (c.author?.id !== undefined ? String(c.author.id) : this.t("comments.unknownAuthor"));
        const created = new Date(c.createdAt ?? 0);
        const valid = !Number.isNaN(created.getTime()) && created.getTime() > 0;
        const rel = valid ? relativeTime(created.getTime(), now) : null;
        const mine = !!user && c.author?.id !== undefined && String(c.author.id) === String(user.id);
        const node: HTMLElement = div({class: `group flex flex-col gap-0.5 pl-2 border-l-2 ${isReply ? "ml-8" : ""}`, "data-comment-id": c.id},
            placeholder
                ? span({class: "text-sm italic opacity-50"}, this.t("comments.removed"))
                : [
                    div({class: "flex items-center gap-2 text-xs"},
                        span({class: "font-semibold"}, name),
                        rel ? span({class: "opacity-50", title: created.toLocaleString()}, this.t(`comments.time.${rel.key}`, {count: rel.count})) : null,
                        span({class: "flex-1"}),
                        div({class: "flex items-center opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity"},
                            !isReply && user ? iconButton("ph-arrow-bend-up-left", this.t("comments.reply"), () => this._startReply(c.id)) : null,
                            mine ? iconButton("ph-trash", this.t("comments.delete"), () => this._delete(c.id), "text-error") : null)),
                    // Text content, never markup: a comment is somebody else's input.
                    div({class: "text-sm whitespace-pre-wrap break-words"}, c.content),
                ]);
        node.style.borderLeftColor = placeholder ? "transparent" : authorColor(name);
        return node;
    }

    private _startReply(id: string) {
        this._replyTo = this._replyTo === id ? null : id;
        this._render();
        this._input.focus();
    }

    private _send() {
        const target = this._target;
        const content = this._input.value.trim();
        if (!content) return;
        if (!this._user()) { toast(this.t("comments.errors.notLoggedIn"), "warn"); return; }
        if (!target) { toast(this.t("comments.errors.noSelection"), "warn"); return; }
        const added = target.layer.addComment(target.id, {content, ...(this._replyTo ? {replyTo: this._replyTo} : {})});
        if (!added) return;
        this._input.value = "";
        this._replyTo = null;
        // The comment lands with the next applied change; the update event repaints.
        target.layer.whenSettled().then(() => { if (this.isOpen) this._render(); });
    }

    private _delete(commentId: string) {
        const target = this._target;
        if (!target || !target.layer.removeComment(target.id, commentId)) return;
        target.layer.whenSettled().then(() => { if (this.isOpen) this._render(); });
    }
}
