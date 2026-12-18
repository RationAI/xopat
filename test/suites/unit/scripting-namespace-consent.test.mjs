/**
 * Switching a namespace off must stop every call into it.
 *
 * The chat consent switch calls `syncNamespaceConsent`, which only flips the namespace's
 * `__self__` grant. `ingestApi` used to mark every method `true` on its own, and the worker
 * manifest and the host dispatcher both accepted a per-method `true` regardless of
 * `__self__` — so a revoked namespace (including a `sensitive` one such as `patient`)
 * vanished from the model's manifest yet stayed fully callable from a script that named it.
 */
import { test, expect } from "@xopat/test-harness";

globalThis.window = globalThis.window ?? globalThis;
globalThis.window.APPLICATION_CONTEXT = globalThis.window.APPLICATION_CONTEXT ?? {
    getOption: (key, def) => def,
};

const { ScriptingManager, buildNamespaceManifestForWorker, isScriptMethodConsented } =
    await import("../../../src/classes/scripting-manager.ts");

class SecretApi {
    namespace = "secret";
    name = "Secret";
    description = "A namespace a user can switch off.";
    sensitive = true;
    static ScriptApiMetadata = { docs: { readName: "Read a name.", readPath: "Read a path." } };
    readName() { return "name"; }
    readPath() { return "/path"; }
    bindInvocationContext() { return this; }
}

/** A manager with only the state `ingestApi` and the consent calls touch. */
async function managerWithSecret() {
    const manager = Object.create(ScriptingManager.prototype);
    manager.namespaces = {};
    manager.viewerActions = {};
    manager._apiInstances = new Map();
    manager._namespacesChangedHandlers = new Set();
    manager._manifestGeneration = 0;
    manager._discoveryMethodName = "describeScriptingApi";
    await manager.ingestApi(new SecretApi());
    return manager;
}

const workerMethods = (manager, ns) =>
    buildNamespaceManifestForWorker(manager.namespaces).find(entry => entry.namespace === ns)?.methods ?? [];

const callable = (manager, ns, method) => isScriptMethodConsented(manager.namespaces[ns], method);

test("an ingested namespace is callable by default @unit @security", async () => {
    const manager = await managerWithSecret();
    expect(callable(manager, "secret", "readName")).toBe(true);
    expect(workerMethods(manager, "secret").sort()).toEqual(["describeScriptingApi", "readName", "readPath"]);
    expect(manager.getMethodManifest([{ namespace: "secret", method: "readName" }])[0].found).toBe(true);
});

test("revoking a namespace through the chat sync revokes every method in it @unit @security", async () => {
    const manager = await managerWithSecret();
    manager.syncNamespaceConsent({ secret: { granted: false } });

    expect(workerMethods(manager, "secret"), "the worker must get no stubs").toEqual([]);

    const [entry] = manager.getMethodManifest([{ namespace: "secret", method: "readName" }]);
    expect(entry.found).toBe(false);
    expect(entry.reason).toBe("not-consented");
    expect(entry.tsSignature).toBeUndefined();

    for (const method of ["readName", "readPath", "describeScriptingApi"]) {
        expect(callable(manager, "secret", method), `${method} must be refused by the host`).toBe(false);
    }
});

test("re-granting the namespace restores calls @unit @security", async () => {
    const manager = await managerWithSecret();
    manager.syncNamespaceConsent({ secret: { granted: false } });
    manager.syncNamespaceConsent({ secret: { granted: true } });
    expect(callable(manager, "secret", "readPath")).toBe(true);
    expect(workerMethods(manager, "secret")).toContain("readPath");
});

test("an explicit per-method grant opens only that method @unit @security", async () => {
    const manager = await managerWithSecret();
    manager.grantNamespaceConsent("secret", false);
    manager.setConsent("secret", "readName", true);
    expect(callable(manager, "secret", "readName")).toBe(true);
    expect(callable(manager, "secret", "readPath")).toBe(false);
    expect(workerMethods(manager, "secret")).toEqual(["readName"]);
});

test("revoking the namespace also revokes earlier per-method grants @unit @security", async () => {
    const manager = await managerWithSecret();
    manager.setConsent("secret", "readName", true);
    manager.grantNamespaceConsent("secret", false);
    expect(callable(manager, "secret", "readName")).toBe(false);
    expect(workerMethods(manager, "secret")).toEqual([]);
});

test("meta keys and undeclared names are never callable @unit @security", async () => {
    const manager = await managerWithSecret();
    for (const key of ["__self__", "_docs", "name", "sensitive", "tsSignature", "nope"]) {
        expect(callable(manager, "secret", key), key).toBe(false);
    }
    expect(isScriptMethodConsented(undefined, "readName")).toBe(false);
});
