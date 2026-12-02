/**
 * In-place editor of one text annotation: a textarea laid over the glyphs the
 * 2D overlay would otherwise draw, in the same font, so typing happens where
 * the text is.
 *
 * Holds no application state — the layer decides what a commit means.
 */

/** Line advance of `drawText` in `overlay.ts`, as a multiple of the font size. */
export const TEXT_LINE_HEIGHT = 1.16;
/** Text annotations smaller than this on screen are still edited at a readable size. */
const MIN_EDIT_PX = 12;
const MAX_EDIT_PX = 400;

export interface TextEditorOptions {
    text: string;
    color: string;
    label: string;
    selectAll?: boolean;
    /** The user finished: blur, or Ctrl/Cmd+Enter. */
    onCommit(text: string): void;
    /** The user gave up: Escape. */
    onCancel(): void;
}

export class TextEditor {
    readonly el: HTMLTextAreaElement;
    private _closed = false;

    constructor(parent: HTMLElement, private options: TextEditorOptions) {
        const van = (globalThis as any).van;
        // Nothing typed or clicked here is a gesture on the slide or an application shortcut.
        const stop = (e: Event) => e.stopPropagation();
        const el: HTMLTextAreaElement = van.tags.textarea({
            value: options.text,
            spellcheck: false,
            "aria-label": options.label,
            style: "position:absolute;pointer-events:auto;margin:0;padding:0;border:none;outline-offset:2px;"
                + "background:rgba(0,0,0,0.25);font-family:sans-serif;resize:none;overflow:hidden;white-space:pre;"
                + `box-sizing:content-box;line-height:${TEXT_LINE_HEIGHT}`,
            onpointerdown: stop, onpointerup: stop, onmousedown: stop, onmouseup: stop, onclick: stop, ondblclick: stop,
            onwheel: stop, ontouchstart: stop, ontouchend: stop, onkeyup: stop, onkeypress: stop, oncontextmenu: stop,
            onkeydown: (e: KeyboardEvent) => {
                e.stopPropagation();
                if (e.key === "Escape") {
                    e.preventDefault();
                    this.cancel();
                } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    this.commit();
                }
            },
            oninput: () => this._fit(),
            onblur: () => this.commit(),
        });
        this.el = el;
        // A class colour may come from an imported file: assigned as a property, never spliced into CSS text.
        el.style.color = options.color;
        el.style.outline = "1px dashed";
        el.style.outlineColor = options.color;
        van.add(parent, el);
        this._fit();
        el.focus({preventScroll: true});
        if (options.selectAll) el.select();
    }

    get value(): string { return String(this.el.value ?? ""); }
    get closed(): boolean { return this._closed; }

    /** Put the editor at a screen position (CSS px, top-left of the text) with the text's on-screen font size. */
    place(x: number, y: number, fontPx: number) {
        const px = Math.max(MIN_EDIT_PX, Math.min(fontPx, MAX_EDIT_PX));
        Object.assign(this.el.style, {left: x + "px", top: y + "px", fontSize: px + "px"});
    }

    /** Size the box to its content: the text is never wrapped or scrolled. */
    private _fit() {
        const lines = this.value.split("\n");
        const longest = lines.reduce((n, line) => Math.max(n, line.length), 0);
        Object.assign(this.el.style, {
            width: (longest + 2) + "ch",
            height: (lines.length * TEXT_LINE_HEIGHT) + "em",
        });
    }

    commit() {
        if (this._close()) this.options.onCommit(this.value);
    }

    cancel() {
        if (this._close()) this.options.onCancel();
    }

    /** Remove without telling anyone (the annotation is gone, the layer is destroyed). */
    destroy() {
        this._close();
    }

    /** Removing a focused element blurs it, so the flag is set before the element goes. */
    private _close(): boolean {
        if (this._closed) return false;
        this._closed = true;
        this.el.remove();
        return true;
    }
}
