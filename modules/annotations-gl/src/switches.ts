/**
 * Module-wide on/off switches with owners. A switch is on unless some owner
 * turned it off, so the capability gate, a UI toggle and an integration that
 * borrows the layer for a moment each keep their own word: one turning a
 * switch back on cannot undo another's "off".
 */
export type SwitchName = "editing" | "interaction" | "visible";

/** Owner the module's own user-facing toggles (UI buttons, the shortcut) speak for. */
export const USER_OWNER = "user";

export class Switches {
    private readonly _off: Record<SwitchName, Set<string>> = {
        editing: new Set(), interaction: new Set(), visible: new Set(),
    };

    /** Is the switch on (no owner holds it off). */
    on(name: SwitchName): boolean {
        return this._off[name].size === 0;
    }

    /** Record one owner's word. Returns whether the switch's effective value changed. */
    set(name: SwitchName, on: boolean, owner: string): boolean {
        const set = this._off[name];
        const was = set.size === 0;
        const key = typeof owner === "string" && owner ? owner : USER_OWNER;
        if (on) set.delete(key); else set.add(key);
        return was !== (set.size === 0);
    }

    /** Owners holding a switch off, for a UI that says why something is unavailable. */
    offBy(name: SwitchName): string[] {
        return Array.from(this._off[name]);
    }
}
