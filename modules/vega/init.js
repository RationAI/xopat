/**
 * Default loader for every vega view built in xOpat.
 *
 * A spec is usually session-supplied (untrusted, AGENTS.md §7), and vega's own
 * loader would `fetch` whatever its `data.url` / image `url` names. Views get a
 * loader that reaches the viewer's own origin only, through the application's
 * HttpClient. Inline `data.values` are unaffected; `vega-secure` replaces this
 * with a loader that reaches nothing. Code that passes its own `loader` keeps it.
 */
(function () {
    const sameOrigin = (uri) => {
        const url = new URL(String(uri), document.baseURI);
        if (!/^https?:$/.test(url.protocol) || url.origin !== new URL(document.baseURI).origin) {
            throw new Error("Vega: only same-origin data may be loaded.");
        }
        return url.href;
    };
    const sameOriginLoader = () => {
        const loader = vega.loader();
        loader.sanitize = async (uri) => ({ href: sameOrigin(uri) });
        loader.load = loader.http = async (uri) => {
            const response = await APPLICATION_CONTEXT.httpClient.fetchRaw(sameOrigin(uri));
            return response.text();
        };
        loader.file = async () => { throw new Error("Vega: file access is not available."); };
        return loader;
    };

    const View = vega.View;
    vega.View = class extends View {
        constructor(runtime, config) {
            super(runtime, { loader: sameOriginLoader(), ...config });
        }
    };
})();
