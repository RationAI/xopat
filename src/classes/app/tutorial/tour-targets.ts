/**
 * What a tour can keep on screen: the registry behind a step's `visible` key.
 *
 * A panel that closes by itself (the un-docked global menu), sits in a hidden
 * tab or was never opened cannot be highlighted. The component that owns such a
 * panel registers how to show it; a step only names it.
 */

/** Undoes one hold. The registry calls it once. */
export type TourTargetRelease = () => void;

export interface TourTarget {
    /**
     * Show the element and keep it shown until the returned function is called,
     * which restores what was there before. Must not store anything as the
     * user's preference: the tour asked, not the user.
     * @param part what follows the first `:` of the name, e.g. `data` in `side-menu:data`
     */
    hold(part?: string): TourTargetRelease | void;
}

export class TourTargets {
    private readonly targets = new Map<string, TourTarget>();
    /** Names held now, in the order they were taken. */
    private readonly held = new Map<string, TourTargetRelease>();

    /**
     * @returns removes this registration, and only this one: a later
     *   registration of the same id stays
     */
    register(id: string, target: TourTarget): () => void {
        this.targets.set(id, target);
        return () => { if (this.targets.get(id) === target) this.targets.delete(id); };
    }

    has(id: string): boolean { return this.targets.has(id); }

    /**
     * Hold exactly `names`. One already held stays untouched, so consecutive
     * steps naming the same panel do not make it blink.
     */
    hold(names: readonly string[]): void {
        // The new ones first: releasing first would close a panel that a new
        // name keeps open under another id.
        const added = new Set<string>();
        for (const name of names) {
            if (this.held.has(name) || added.has(name)) continue;
            added.add(name);
            const release = this.take(name);
            if (release) this.held.set(name, release);
        }
        for (const name of [...this.held.keys()].reverse()) {
            if (!names.includes(name)) this.release(name);
        }
    }

    releaseAll(): void { this.hold([]); }

    /** The full name wins over its part before the first `:`. */
    private take(name: string): TourTargetRelease | undefined {
        const colon = name.indexOf(":");
        const own = this.targets.get(name);
        const target = own ?? (colon > 0 ? this.targets.get(name.slice(0, colon)) : undefined);
        if (!target) {
            console.warn("Tutorial step wants", name, "visible, but nothing registered it.");
            return undefined;
        }
        try {
            return target.hold(own ? undefined : name.slice(colon + 1)) || (() => {});
        } catch (e) {
            console.error("Tutorial could not show", name, e);
            return undefined;
        }
    }

    private release(name: string): void {
        const release = this.held.get(name);
        this.held.delete(name);
        try {
            release?.();
        } catch (e) {
            console.error("Tutorial could not restore", name, e);
        }
    }
}
