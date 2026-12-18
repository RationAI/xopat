(function () {
    const parser = vega.parse;
    vega.parse = (x, _, __) => parser(x, null, {ast: true});

    const refuse = async () => { throw new Error("Vega: remote data is disabled in secure mode."); };
    const refusingLoader = () => {
        const loader = vega.loader();
        loader.load = loader.http = loader.file = loader.sanitize = refuse;
        return loader;
    };

    const View = vega.View;
    vega.View = class extends View {
        constructor(runtime, config) {
            super(runtime, {
                // Secure mode: a view built without an explicit loader gets one
                // that reaches nothing. A spec is untrusted input, and vega's
                // default loader would fetch whatever `data.url` names.
                loader: refusingLoader(),
                ...config,
                expr: vega.expressionInterpreter
            });
        }
    };
})();