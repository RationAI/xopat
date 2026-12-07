import {tags} from "../env";
import {virtualWindow} from "./model";

const {div} = tags;

/** Tallest element the list ever asks the browser for (below every engine's limit). */
const MAX_DOM_HEIGHT = 8_000_000;

export interface VirtualListOptions {
    rowHeight: number;
    /** Build the row at an index. Called only for rows on screen. */
    render(index: number): HTMLElement | null;
    class?: string;
}

/**
 * A scrolling list that only ever holds the rows on screen. However many rows
 * it stands for, a repaint builds a few dozen nodes.
 */
export class VirtualList {
    readonly el: HTMLElement;
    private readonly _spacer: HTMLElement;
    private readonly _rows: HTMLElement;
    private _count = 0;
    private _raf = 0;
    private _first = 0;
    private _last = -1;

    constructor(private readonly o: VirtualListOptions) {
        this._rows = div({style: "position:absolute;left:0;right:0;top:0"});
        this._spacer = div({style: "position:relative;width:100%"}, this._rows);
        this.el = div({
            class: o.class ?? "",
            style: "overflow-y:auto;overflow-x:hidden;position:relative",
            onscroll: () => this._schedule(),
        }, this._spacer);
    }

    get count(): number { return this._count; }
    get firstVisible(): number { return this._first; }
    get lastVisible(): number { return this._last; }

    setCount(n: number) {
        this._count = Math.max(0, n | 0);
        this.refresh();
    }

    private _schedule() {
        if (this._raf) return;
        this._raf = requestAnimationFrame(() => { this._raf = 0; this.refresh(); });
    }

    /** Rebuild the rows on screen (after the data behind them changed, or a scroll). */
    refresh() {
        const viewport = this.el.clientHeight;
        // Not laid out (the tab is closed): nothing to paint, and nothing is wasted.
        if (!viewport && !this.el.isConnected) return;
        const w = virtualWindow({rowCount: this._count, rowHeight: this.o.rowHeight, viewport: viewport || this.o.rowHeight * 12,
            scrollTop: this.el.scrollTop, maxHeight: MAX_DOM_HEIGHT});
        this._spacer.style.height = `${w.domHeight}px`;
        this._rows.style.transform = `translateY(${w.offset}px)`;
        this._first = w.first;
        this._last = w.last;
        const nodes: HTMLElement[] = [];
        for (let i = w.first; i <= w.last; i++) {
            const node = this.o.render(i);
            if (!node) continue;
            node.style.height = `${this.o.rowHeight}px`;
            node.style.boxSizing = "border-box";
            nodes.push(node);
        }
        this._rows.replaceChildren(...nodes);
    }

    /** Bring a row into view if it is not. */
    reveal(index: number) {
        if (index < 0 || index >= this._count) return;
        const viewport = this.el.clientHeight || this.o.rowHeight * 12;
        const full = this._count * this.o.rowHeight;
        const dom = Math.min(full, Math.max(MAX_DOM_HEIGHT, viewport));
        const scale = dom > viewport && full > dom ? (full - viewport) / (dom - viewport) : 1;
        const top = this.el.scrollTop * scale;
        const y = index * this.o.rowHeight;
        if (y >= top && y + this.o.rowHeight <= top + viewport) return;
        this.el.scrollTop = Math.max(0, y - viewport / 2) / scale;
        this.refresh();
    }

    destroy() {
        if (this._raf) cancelAnimationFrame(this._raf);
        this._raf = 0;
        this.el.remove();
    }
}
