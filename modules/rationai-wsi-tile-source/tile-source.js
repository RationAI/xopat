// noinspection JSUnresolvedVariable

/**
 * Describe the pixel encoding of a TIFF transfer out of a WSI-Service slide-info
 * response. The service describes the slide, not the transfer: `channel_depth`
 * is the native bit depth and only survives a TIFF transfer, so callers gate on
 * that themselves.
 *
 * Shape is the `getSampleEncoding()` convention consumed by the `geotiff` module
 * (`TiffSampleEncoding` in `modules/geotiff/geotiff.d.ts`) — a plain data
 * contract, no dependency on that module. Version 0: values arrive in the file's
 * own range and the consumer normalizes.
 *
 * @param {object} data slide info as returned by `/info`
 * @return {TiffSampleEncoding|undefined} undefined when the service says nothing usable
 */
function encodingFromSlideInfo(data) {
    if (!data) return undefined;
    const bits = Number(data.channel_depth);
    const channels = Array.isArray(data.channels) ? data.channels : undefined;
    if (!Number.isFinite(bits) || bits <= 0) return undefined;

    const count = channels?.length || 1;
    const max = Math.pow(2, bits) - 1;
    const out = [];
    for (let i = 0; i < count; i++) {
        const ch = channels?.[i];
        out.push({
            bits,
            sampleFormat: 1,
            scale: max,
            offset: 0,
            name: typeof ch === 'object' ? ch?.name : undefined,
            color: typeof ch === 'object' ? ch?.color_hint || ch?.color : undefined,
        });
    }
    return {
        version: 0,
        channels: out,
        interpretation: count === 3 || count === 4 ? "image" : "data",
        origin: "wsi-service:info",
    };
}

/**
 * @class RationaiStandaloneV3TileSource
 * @memberof OpenSeadragon
 * @extends OpenSeadragon.TileSource
 * @param {object} options configuration either empaia info response or list of these objects
 */
OpenSeadragon.RationaiStandaloneV3TileSource = class extends OpenSeadragon.TileSource {

    /**
     * Opt into direct construction by the slide-protocol registry — a
     * `slide_protocols` entry may name this class via
     * `"tileSourceClass": "RationaiStandaloneV3TileSource"`, which skips OSD's
     * autodetection entirely. Requires configuring `this` in place from
     * `getImageInfo` (see below) and an idempotent `setSourceOptions`.
     * Contract: `src/tile-source.ts`.
     */
    static xopatSelfConfiguring = true;

    /** `tilesUrl`s whose service answered the `/files` batch endpoint with 404/405/501. */
    static _batchUnsupported = new Set();

    /** Blob type for a batched ZIP entry, by its extension. */
    static _BATCH_MIME = {
        jpeg: "image/jpeg", jpg: "image/jpeg", png: "image/png", webp: "image/webp",
        gif: "image/gif", bmp: "image/bmp", tiff: "image/tiff", tif: "image/tiff",
    };

    constructor(options) {
        super(options);

        if (!this.__configuredDownload) {
            this._setDownloadHandler(options.multifetch);
        }

        // Auth (JWT and friends) is owned by the per-source HttpClient stamped
        // by the slide-protocol registry (`__xopatHttpClient`). No more manual
        // `XOpatUser` listener juggling here — the client refreshes secrets on
        // 401 via its own pipeline. Protocols without a registered HttpClient
        // fall back to bare fetch with whatever `ajaxHeaders` OSD passes.
        this._qArgs = "";
        // Info-endpoint query fragment (see setSourceOptions). Only non-empty when
        // options were applied before the metadata request, i.e. for a source the
        // slide-protocol registry constructed directly.
        this._infoQuery = "";
        this._dataFormat = "rasterBlob";
        // Initialize so getMetadata() / getDisplayMetadata() always return
        // a usable shape even before _getInfo resolves or when it fails.
        if (!this.metadata) this.metadata = {};
    }

    /**
     * Issue a GET (or whatever `init` says) routed through this source's
     * per-protocol HttpClient when one was stamped by the slide-protocol
     * registry. A protocol that declares no `httpClient` block in env.json goes
     * through the application's client instead: a public cross-origin image
     * server is still reached without credentials, a same-origin one with the
     * viewer's. Never the native `fetch`; a non-2xx rejects with `HTTPError`.
     */
    _fetch(url, init = undefined) {
        const client = this.resolveHttpClient();
        if (!client) return Promise.reject(new Error("No HttpClient available; refusing to fetch without one."));
        return client.fetchRaw(url, init);
    }

    /**
     * WSI Server Source Options. For available options see the server documentation.
     * @param {SlideSourceOptions} options
     * @param {?String} options.format - image format, default undefined, 'tiff', 'jpeg', 'png', 'bmp'..
     * @param {?Number} options.quality - image quality, default undefined, 0-100
     * @param {?'all'|Array<number>} options.channels - applies only for 'tiff' format, channels to fetch
     * @param {?String} options.plugin - name of the WSI-Service slide-reader plugin to use
     *     (e.g. 'openslide', 'tifffile', 'wsidicom'). When unset, the server auto-detects.
     *     Forwarded as the `plugin` query parameter on tile/thumbnail/label/ICC requests,
     *     and — when this source was constructed directly by the slide-protocol registry
     *     (`"tileSourceClass": "RationaiStandaloneV3TileSource"`) — on the initial
     *     slide-info fetch as well.
     *
     * Called up to twice with the same object (before the info request, and again
     * once the metadata is known); see the contract in `src/tile-source.ts`. Hence
     * every parameter is `delete`d before being conditionally re-`set`: the argument
     * is the COMPLETE desired option set, so dropping an option must drop the
     * corresponding query parameter too.
     */
    setSourceOptions(options) {
        const params = new URLSearchParams(this._qArgs || '');
        const availableChannels = this.data && this.data.channels;
        const channelCount = Array.isArray(availableChannels) ? availableChannels.length : undefined;
        const format =
            options.format !== undefined
                ? options.format
                : (channelCount !== undefined && channelCount !== 3 && channelCount !== 4 ? 'tiff' : undefined);

        params.delete('image_format');
        if (format) {
            params.set('image_format', format);
        }
        this._dataFormat = format === 'tiff' ? 'rawTiff' : 'rasterBlob';

        params.delete('image_quality');
        if (options.quality) {
            params.set('image_quality', options.quality);
        }

        params.delete('plugin');
        if (options.plugin) {
            params.set('plugin', String(options.plugin));
        }

        // Info-endpoint query: a deliberate allow-list, not a passthrough of the
        // whole (session-supplied) options bag onto the operator's info URL.
        // `image_format` / `image_quality` / `image_channels` are tile-only.
        const infoParams = new URLSearchParams();
        if (options.plugin) infoParams.set('plugin', String(options.plugin));
        this._infoQuery = infoParams.toString();

        const channelsOpt =
            options.channels !== undefined
                ? options.channels
                : (options.image_channels !== undefined ? options.image_channels : 'all');

        const addChannelParam = id => {
            if (id === undefined || id === null) return;
            params.append('image_channels', String(id));
        };

        params.delete('image_channels');

        if (channelsOpt === 'all') {
            // Use all IDs from slide info if available
            if (Array.isArray(availableChannels) && availableChannels.length > 0) {
                for (const ch of availableChannels) {
                    // Channel might be a number or an object
                    if (typeof ch === 'number') {
                        addChannelParam(ch);
                    } else if (typeof ch === 'object') {
                        addChannelParam(
                            ch.id ??
                            ch.channel_id ??
                            ch.index
                        );
                    }
                }
            }
            // else: no channel info known → fall back to server default
        } else if (Array.isArray(channelsOpt)) {
            for (const ch of channelsOpt) {
                addChannelParam(ch);
            }
        }

        this._qArgs = params.toString();
        if (this._qArgs.length > 0) {
            this._qArgs = '&' + this._qArgs;
        }
    }

    /**
     * Determine if the data and/or url imply the image service is supported by
     * this tile source.
     * @param {(Object|Array<Object>)} data
     * @param {String} url
     */
    supports( data, url ) {
        if (data.url && data.type && data.type === "empaia-standalone") {
            // Auth headers (if any) come from the per-source HttpClient at
            // request time; no need to stamp Authorization on `data.ajaxHeaders` here.
            return true;
        }

        if (!url && !Array.isArray(data) && typeof data !== "object") return false;
        //multi-tile or single tile access
        let match = url.match(/^(\/?[^\/].*\/v3\/files)\/info/i);
        if (match) {
            data = data || [{}];
            data[0].tilesUrl = match[1];
            return true;
        }
        match = url.match(/^(\/?[^\/].*\/v3\/slides)\/info/i);
        if (match) {
            data = data || {};
            data.tilesUrl = match[1];
            return true;
        }
        return false;
    }

    /**
     * @function
     * @param {(Object|XMLDocument)} data - the raw configuration
     * @param {String} url - the url the data was retrieved from if any.
     * @param {String} postData - data for the post request or null
     * @return {Object} options - A dictionary of keyword arguments sufficient
     *      to configure this tile sources constructor.
     */
    configure( data, url, postData ) {
        if (data.type === "empaia-standalone" && !data.id) {
            // Legacy JSON-blob template path: `data.url` is set, so the constructed
            // instance re-enters getImageInfo() and configure() runs a second time
            // with the real slide info. Prefer the `tileSourceClass` protocol entry
            // (see README) — it also gets the options in before the info request.
            // Placeholder; real slide metadata will be configured after _getInfo resolves.
            data._isVector = false;
            return data;
        }

        // Auth is owned by the per-source HttpClient (`__xopatHttpClient`); no
        // need to materialise an `Authorization` header here.
        if (!Array.isArray(data)) {
            if (!data) {
                this.metadata = {error: "Invalid data: no data available for given url " + url}
                return;
            }

            if (data.format && data.format.toLowerCase().includes('mvt')) {
                // Vector MVT path using WSI-Service tile URL conventions.
                if (!Array.isArray(data.levels) || data.levels.length === 0) {
                    console.error('RationaiStandaloneV3TileSource: MVT slide info missing levels', data);
                    return undefined;
                }
                // data.tilesUrl is set by supports() in the standard flow. In the
                // empaia-standalone flow _getInfo calls configure() with raw server JSON
                // that does not carry tilesUrl, so fall back to extracting it from url.
                const tilesUrl = data.tilesUrl
                    || url?.match(/^(\/?[^\/].*\/v3\/(?:files|slides))/i)?.[1];
                if (!tilesUrl || !data.id) {
                    console.error('RationaiStandaloneV3TileSource: MVT configure missing tilesUrl or id', { tilesUrl, id: data.id });
                    return undefined;
                }
                const tileSize = data.tile_extent?.x || 512;
                const maxLevel = data.levels.length - 1;
                const template = `${tilesUrl}/tile/level/{z}/tile/{x}/{y}?slide_id=${data.id}`;
                const worldSize = Math.pow(2, maxLevel) * tileSize;
                return {
                    _isVector: true,
                    template,
                    scheme: 'xyz',
                    tileSize,
                    minLevel: 0,
                    maxLevel,
                    width: worldSize,
                    height: worldSize,
                    // MVT coordinate extent: 4096 is the Mapbox Vector Tile spec constant
                    // (tile-internal coordinate space). WSI-Service does not expose this
                    // separately; tile_extent is the pixel size, not the MVT extent.
                    extent: 4096,
                    // defaultStyle() lives in flex-renderer; null lets the MVT pipeline apply it.
                    style: data.style || null,
                    useNativeLines: false,
                    // Let the MVT pipeline fall back to FlexDrawer._defaultHttpAdapter.
                    httpAdapter: null,
                    innerFormat: data.format,
                    multifetch: false,
                    fileId: data.id,
                    tilesUrl: tilesUrl,
                    metadata: (() => {
                        const ps = data.pixel_size_nm;
                        const x = ps?.x, y = ps?.y;
                        if (x == null || y == null || x === 1000000 || y === 1000000) return {};
                        return { micronsX: x / 1000, micronsY: y / 1000 };
                    })(),
                    data: data,
                };
            }

            //unset if default value
            let chosenMq = data.pixel_size_nm;
            let size = data.extent, tile = data.tile_extent;
            if (chosenMq.x === 1000000) chosenMq = null;
            return {
                _isVector: false,
                width: size.x,
                height: size.y,
                // Emit unprefixed tileWidth/tileHeight (NOT tileSize): OSD's ready
                // handler treats `tileSize` as square and would overwrite a
                // non-square _tileHeight, spawning a phantom extra tile row.
                tileWidth: tile.x,
                tileHeight: tile.y,
                maxLevel: data.levels.length-1,
                minLevel: 0,
                tileOverlap: 0,
                fileId: data.id,
                tilesUrl: data.tilesUrl,
                innerFormat: data.format,
                multifetch: false,
                // Focal-plane (z-stack) axis. WSI-Service reports the plane count
                // as extent.z; the tile/hash-key depth query rides on `?z=`.
                // Static call — `this` may be a base TileSource here (see method doc).
                ...OpenSeadragon.RationaiStandaloneV3TileSource._buildZStack(size, chosenMq),
                // values returned here get attached to 'this', we return this.metadata in getMetadata()
                metadata: {
                    // empaia stores pixel size in nanometers, we need microns
                    micronsX: chosenMq?.x / 1000,
                    micronsY: chosenMq?.y / 1000,
                },
                data: data
            };
        }

        if (data.length === 0) {
            this.metadata = {error: "Invalid data: no data available for given url " + url}
            return;
        }

        let width         = Infinity,
            height        = Infinity,
            chosenMq      = undefined,
            represent     = undefined,
            tileSizeX      = undefined,
            tileSizeY      = undefined,
            maxLevel      = Infinity,
            tileOverlap   = 0;

        for (let i = 0; i < data.length; i++) {
            let image = data[i],
                imageWidth = parseInt( image.extent.x, 10 ),
                imageHeight = parseInt( image.extent.y, 10 ),
                imageTileSizeX = parseInt( image.tile_extent.x, 10 ),
                imageTileSizeY = parseInt( image.tile_extent.y, 10 );

            if (imageWidth < 1 || imageHeight < 1) {
                image.error = "Missing image data.";
                continue;
            }

            if (tileSizeX === undefined) {
                tileSizeX = imageTileSizeX;
                tileSizeY = imageTileSizeY;
            }

            if (imageTileSizeX !== tileSizeX || imageTileSizeY !== tileSizeY) {
                image.error = "Incompatible layer: the rendering might contain artifacts.";
            }

            if (imageWidth < width || imageHeight < height) {
                //possibly experiment with taking maximum
                width = imageWidth;
                height = imageHeight;
                represent = image;
                chosenMq = image.pixel_size_nm;
            }
            maxLevel = Math.min(maxLevel, image.levels.length);
        }

        //unset if default value
        if (chosenMq.x === 1000000) chosenMq = null;
        return {
            _isVector: false,
            width: width, /* width *required */
            height: height, /* height *required */
            // Unprefixed tileWidth/tileHeight so OSD honors non-square base tiles
            // (a `tileSize` here would force square and add a phantom tile row).
            tileWidth: tileSizeX,
            tileHeight: tileSizeY,
            tileOverlap: tileOverlap, /* tileOverlap *required */
            minLevel: 0, /* minLevel */
            maxLevel: maxLevel-1, /* maxLevel */
            fileId: data.map(image => image.id).join(','),
            innerFormat: data[0].format,
            tilesUrl: data[0].tilesUrl,
            multifetch: true,
            ...OpenSeadragon.RationaiStandaloneV3TileSource._buildZStack(represent?.extent, chosenMq),
            data: represent,
            dataSet: data,
            metadata: {
                micronsX: chosenMq?.x / 1000,
                micronsY: chosenMq?.y / 1000,
            },
        };
    }

    /**
     * Build the z-stack (focal-plane) descriptor from slide-info extent.
     * Returns props merged onto the real instance via configure(): `zStack`
     * (read by the core ViewerDepthController) and `_activeZ`. Absent /
     * single-plane slides report `count: 1` so the depth navigator stays hidden
     * and tile URLs / hash keys are unchanged.
     *
     * STATIC on purpose: OSD invokes `configure()` with `this` bound to a base
     * `$.TileSource` autodetect instance (it calls the real type's configure via
     * `RealType.prototype.configure.apply(genericInstance, …)`), so `this` there
     * does NOT have subclass instance methods. Call it by the global class name.
     * @param {?{x:Number,y:Number,z:Number}} extent
     * @param {?{z:Number}} pixelSizeNm
     */
    static _buildZStack(extent, pixelSizeNm) {
        const count = Math.max(1, parseInt(extent?.z, 10) || 1);
        const spacingNm = pixelSizeNm?.z;
        return {
            _activeZ: 0,
            zStack: {
                count,
                index: 0,
                spacingUm: (Number.isFinite(spacingNm) && spacingNm !== 1000000) ? spacingNm / 1000 : undefined,
            },
        };
    }

    /**
     * Set the active focal plane. Only mutates identity state (URL + hash key);
     * the core ViewerDepthController triggers the tile refetch after this call.
     * @param {Number} index
     */
    setZDepth(index) {
        if (!this.zStack || this.zStack.count <= 1) return;
        const i = Math.max(0, Math.min(this.zStack.count - 1, parseInt(index, 10) || 0));
        this._activeZ = i;
        this.zStack.index = i;
    }

    /** Depth query suffix, empty for non-z-stack slides so URLs stay stable. */
    _zQuery() {
        return (this.zStack && this.zStack.count > 1) ? `&z=${this._activeZ || 0}` : "";
    }

    getLevelScale(level) {
        const serverLevel = this.maxLevel - level;
        const levels = this.data.levels;

        const getDS = (lvl, idx) => {
            if (lvl.downsample_factor != null) return Number(lvl.downsample_factor);
            if (lvl.downsample != null)        return Number(lvl.downsample);
            // worst-case fallback
            return Math.pow(2, idx);
        };

        const dsBase = getDS(levels[0], 0);
        const dsHere = getDS(levels[serverLevel], serverLevel);
        return dsBase / dsHere;
    }

    /**
     * Configures THIS instance in place from the WSI-Service `/info` response —
     * the `xopatSelfConfiguring` contract. Runs whenever the instance was built
     * with a url and is not ready yet, which covers both entry points:
     *  - the slide-protocol registry constructing us directly from a
     *    `tileSourceClass` entry (options already applied — see `_infoArgs`), and
     *  - the legacy `{"url": …, "type": "empaia-standalone"}` template, where
     *    `configure()` returns the bootstrap object.
     *
     * It never runs on an autodetected source: there OSD calls the BASE
     * `getImageInfo` on a generic probe instance and builds the real one with
     * `ready: true`.
     */
    getImageInfo(url) {
        let match = url.match(/^(\/?[^\/].*\/v3\/files)\/info/i);
        if (match) {
            this._setDownloadHandler(true);
            return this._getInfo(url, match[1]);
        }
        match = url.match(/^(\/?[^\/].*\/v3\/slides)\/info/i);
        if (match) {
            this._setDownloadHandler(false);
            return this._getInfo(url, match[1]);
        }
        // Not a WSI-Service info endpoint — degrade to autodetection rather than
        // throwing: this runs inside a setTimeout where nothing can catch it.
        console.warn("RationaiStandaloneV3TileSource: not a WSI-Service /info URL, " +
            "falling back to OSD autodetection:", url);
        return super.getImageInfo(url);
    }

    /** Virtual-region split support (`src/tile-source.ts` → supportsRegionCompositing).
     *  Raster tiles are plain fetchable images unless the transfer is raw TIFF,
     *  multiplex ZIP, or MVT vector. */
    get supportsRegionCompositing() {
        return !this._isVector && !this._multiplex && this._dataFormat === "rasterBlob";
    }

    _getInfo(url, tilesUrl) {
        // Options that the /info endpoint itself understands (e.g. the slide
        // reader `plugin`) are appended here — this is the only point at which
        // `setSourceOptions` can influence the metadata request, and it works
        // only because the registry applies options synchronously at
        // construction, before OSD's deferred getImageInfo call.
        if (this._infoQuery && !/[?&]plugin=/.test(url)) {
            url = url + (url.includes("?") ? "&" : "?") + this._infoQuery;
        }
        this._fetch(url, {
            headers: this.ajaxHeaders || {}
        }).then(async res => {
            const text = await res.text();
            let json;
            try { json = JSON.parse(text) } catch (e) {}
            if (res.status !== 200 || !json) {
                throw new HTTPError("Empaia standalone failed to fetch image info!", json || text, res.error);
            }
            return json;
        }).then(imageInfo => {
            const data = this.configure(imageInfo, url, null);
            // necessary TileSource props that wont get set manually
            data.dimensions  = new OpenSeadragon.Point( data.width, data.height );
            data.aspectRatio = data.width / data.height;
            data.tilesUrl = tilesUrl;
            data.ready = true;
            OpenSeadragon.extend(this, data);
            this.raiseEvent('ready', {tileSource: this});
        }).catch(e => {
            // Capture the error on the source so getMetadata / getDisplayMetadata
            // surface it in the Slide Information panel instead of silently
            // returning undefined.
            this.metadata = { ...(this.metadata || {}), error: (e && (e.message || String(e))) || "Failed to load slide info." };
            this.raiseEvent( 'open-failed', {
                message: e,
                source: url,
                postData: null
            });
        });
    }

    getMetadata() {
        return this.metadata;
    }

    /**
     * Pixel encoding of the samples this source actually delivers.
     *
     * Only a TIFF transfer preserves the slide's native bit depth — every 8-bit
     * image format discards it — so the descriptor is `undefined` unless tiles
     * come back as `rawTiff`. Note that `image_format` is a tile-only parameter
     * (see `setSourceOptions`): the info response describes the *slide*, which
     * is exactly what is needed here.
     * @return {TiffSampleEncoding|undefined}
     */
    getSampleEncoding() {
        if (this._dataFormat !== 'rawTiff') return undefined;
        return encodingFromSlideInfo(this.data);
    }

    getDisplayMetadata() {
        const m = this.metadata || {};
        if (m.error) return [{ title: "Slide unavailable", description: String(m.error) }];

        const fields = [];
        if (this.width != null && this.height != null) {
            fields.push({ label: "Dimensions", value: `${this.width} × ${this.height} px` });
        }
        const tw = this._tileWidth ?? this.tileSize;
        const th = this._tileHeight ?? this.tileSize;
        if (tw != null) {
            fields.push({ label: "Tile size", value: th != null && th !== tw ? `${tw} × ${th} px` : `${tw} px` });
        }
        if (Number.isFinite(this.maxLevel)) {
            fields.push({ label: "Pyramid levels", value: this.maxLevel + 1 });
        }
        if (Number.isFinite(m.micronsX) && Number.isFinite(m.micronsY)) {
            fields.push({ label: "Pixel size", value: `${Number(m.micronsX).toFixed(3)} × ${Number(m.micronsY).toFixed(3)} µm` });
        }
        if (this.fileId) fields.push({ label: "Slide ID", value: String(this.fileId) });
        if (this.innerFormat) fields.push({ label: "Format", value: String(this.innerFormat) });
        // Transfer encoding + bit depth: the two things that decide whether the
        // render can be quantitative at all. Cheap to show, and it turns "why is
        // my 16-bit slide flat?" into a one-glance answer.
        const channels = Array.isArray(this.data?.channels) ? this.data.channels.length : undefined;
        if (channels) fields.push({ label: "Channels", value: channels });
        if (Number.isFinite(Number(this.data?.channel_depth))) {
            fields.push({ label: "Bit depth", value: `${Number(this.data.channel_depth)} bit` });
        }
        if (this._dataFormat) fields.push({ label: "Transfer", value: String(this._dataFormat) });
        return fields.length ? [{ title: "RationAI slide", fields }] : [];
    }

    /**
     * @param {Number} level
     * @param {Number} x
     * @param {Number} y
     * @return {string}
     */
    getTileUrl( level, x, y ) {
        if (this._isVector) {
            // WSI-Service level 0 is the highest resolution; OSD level 0 is the lowest.
            const wsiLevel = this.maxLevel - level;
            const ty = this.scheme === 'tms' ? ((1 << level) - 1 - y) : y;
            return this.template
                .replace('{z}', wsiLevel)
                .replace('{x}', x)
                .replace('{y}', ty);
        }
        return this.getUrl(level, x, y);
    }

    /**
     * More generic for other approaches
     * @param {Number} level
     * @param {Number} x
     * @param {Number} y
     * @param {String} tiles optionally, provide tiles URL
     * @return {string}
     */
    getUrl( level, x, y, tiles=this.tilesUrl ) {
        level = this.maxLevel-level; //OSD assumes max level is biggest number, query vice versa,

        const z = this._zQuery();
        if (this.multifetch) {
            //endpoint files/tile/level/[L]/tile/[X]/[Y]/?paths=id,list,separated,by,commas
            return `${tiles}/tile/level/${level}/tile/${x}/${y}?paths=${this.fileId}${this._qArgs}${z}`;
        }
        //endpoint slides/tile/level/[L]/tile/[X]/[Y]/?slide_id=id
        return `${tiles}/tile/level/${level}/tile/${x}/${y}?slide_id=${this.fileId}${this._qArgs}${z}`;
    }

    async getThumbnail({ targetWidth = 512 } = {}) {
        targetWidth = Math.min(targetWidth, 500); //default max value
        const res = await this._fetch(
            `${this.tilesUrl}/thumbnail/max_size/${targetWidth}/${targetWidth}?slide_id=${this.fileId}${this._qArgs}`
        );
        return res.blob();
    }

    async getLabel() {
        const targetWidth = 250;
        const res = await this._fetch(
            `${this.tilesUrl}/label/max_size/${targetWidth}/${targetWidth}?slide_id=${this.fileId}${this._qArgs}`
        );
        return res.blob();
    }

    /**
     * The original slide file is downloadable when the service says so. WSI
     * Service reports it per slide as `raw_download` on the info response —
     * `false` when the deployment disabled raw access or the storage backend
     * cannot serve the source file.
     *
     * Multiplexed `/v3/files` sources are excluded: that handle addresses N
     * slides at once (`fileId` is a comma-joined list), so there is no single
     * original file to hand back.
     *
     * @returns {boolean}
     */
    canDownloadSlideFile() {
        return !this.multifetch && this.data?.raw_download === true;
    }

    /**
     * Location of the original slide file. The `?slide_id=` form matches every
     * other endpoint of this API (`/info`, `/thumbnail/...`, `/icc_profile`).
     * The file is served with a `Content-Disposition`, so no name is forced.
     *
     * @returns {Promise<SlideFileDownload|undefined>}
     */
    async getSlideFileDownload() {
        if (!this.canDownloadSlideFile()) return undefined;
        return {
            url: `${this.tilesUrl}/download?slide_id=${this.fileId}`,
            client: this.__xopatHttpClient,
        };
    }

    /**
     * @returns {Promise<ArrayBuffer>}
     */
    async downloadICCProfile() {
        const res = await this._fetch(`${this.tilesUrl}/icc_profile?slide_id=${this.fileId}`);
        return res.arrayBuffer();
    }

    _setDownloadHandler(isMultiplex) {
        // Read by `supportsRegionCompositing`: a ZIP multiplex tile is not a plain image.
        this._multiplex = !!isMultiplex;

        let blackImage = (context, resolve, reject) => {
            const canvas = document.createElement('canvas');
            canvas.width = context.getTileWidth();
            canvas.height = context.getTileHeight();
            const ctx = canvas.getContext('2d');
            ctx.fillRect(0, 0, canvas.width, canvas.height);

            const img = new Image(canvas.width, canvas.height);
            img.onload = () => {
                //next promise just returns the created object
                blackImage = (context, ready, _) => ready(img);
                resolve(img);
            };
            img.onerror = img.onabort = reject;
            img.src = canvas.toDataURL();
        };

        if (isMultiplex) {
            // Override only the raster path; downloadTileStart remains the raster/vector dispatcher.
            this.__cached_rasterDownload = this._rasterDownloadTileStart;
            this._rasterDownloadTileStart = function(context) {
                const abort = context.finish.bind(context, null, undefined);
                if (!context.loadWithAjax) {
                    abort("DeepZoomExt protocol with ZIP does not support fetching data without ajax!");
                }

                var dataStore = context.userData;
                // Auth headers (if any) are injected by the patched
                // `OpenSeadragon.makeAjaxRequest` when this source carries a
                // `__xopatHttpClient`. Nothing to add manually.
                const _this = this;

                dataStore.request = OpenSeadragon.makeAjaxRequest({
                    url: context.src,
                    withCredentials: context.ajaxWithCredentials,
                    headers: context.ajaxHeaders,
                    responseType: "arraybuffer",
                    postData: context.postData,
                    success: async function(request) {
                        var blb;
                        try {
                            blb = new window.Blob([request.response]);
                        } catch (e) {
                            var BlobBuilder = (
                                window.BlobBuilder ||
                                window.WebKitBlobBuilder ||
                                window.MozBlobBuilder ||
                                window.MSBlobBuilder
                            );
                            if (e.name === 'TypeError' && BlobBuilder) {
                                var bb = new BlobBuilder();
                                bb.append(request.response);
                                blb = bb.getBlob();
                            }
                        }
                        // If the blob is empty for some reason consider the image load a failure.
                        if (blb.size === 0) {
                            return abort("Empty image response.");
                        }

                        const {zip, entries} = await unzipit.unzipRaw(blb);
                        Promise.all(
                            Object.entries(entries).map(([name, entry]) => {
                                if (entry.name.endsWith(".err")) {
                                    return new Promise((resolve, reject) => blackImage(_this, resolve, reject));
                                }

                                return new Promise((resolve, reject) => {
                                    entry.blob().then(blob => {
                                        if (blob.size > 0) {
                                            const img = new Image(), url = URL.createObjectURL(blob);
                                            img.onload = () => {
                                                URL.revokeObjectURL(url);
                                                resolve(img);
                                            };
                                            img.onerror = img.onabort = () => {
                                                URL.revokeObjectURL(url);
                                                reject();
                                            };
                                            img.src = url;
                                        } else blackImage(_this, resolve, reject);
                                    });
                                });
                            })
                        ).then(result =>
                            //we return array of promise responses - images
                            // todo does not work well -> fix this
                            context.finish(result, dataStore.request, "image[]")
                        ).catch(
                            abort
                        );
                    },
                    error(request) {
                        abort("Image load aborted - XHR error");
                    }
                });
            }
            //no need to provide downloadTileAbort since we keep the meta structure
            this.__cached_downloadTileAbort = this.downloadTileAbort;
            this.downloadTileAbort = OpenSeadragon.TileSource.prototype.downloadTileAbort;
        } else if (this.__cached_rasterDownload) {
            this._rasterDownloadTileStart = this.__cached_rasterDownload;
            this.downloadTileAbort = this.__cached_downloadTileAbort;
        }
        this.__configuredDownload = true;
    }

    // Single-tile raster download path. Routes through the per-source HttpClient
    // (proxy + CSRF + auth) when present, falls back to bare fetch otherwise.
    // Kept separate from downloadTileStart so `_setDownloadHandler` can swap
    // between this and the multiplex (zip) path. It passes `this._dataFormat`
    // ("rawTiff" for multi-channel TIFF, "rasterBlob" otherwise) to
    // `imageJob.finish` — the same contract the prototype patch in
    // `src/tile-source.ts` now honors.
    _rasterDownloadTileStart(imageJob) {
        const controller = new AbortController();
        imageJob.userData.abortController = controller;
        this._fetch(imageJob.src, {
            method: "GET",
            headers: imageJob.ajaxHeaders || {},
            signal: controller.signal,
            body: imageJob.postData || undefined,
        }).then(res => res.blob()).then(data => {
            if (controller.signal.aborted) return;
            if (data.size === 0) imageJob.fail("Empty image response.", null);
            else imageJob.finish(data, null, this._dataFormat);
        }).catch(e => {
            if (controller.signal.aborted) return;
            imageJob.fail('Failed to fetch tile: ' + (e?.message ?? e), null);
        });
    }

    /* ------------- Cross-layer tile batching (WSI-Service /v3/files/batch) -------------
     *
     * Every overlay is its own TiledImage (own shader, cache, opacity, z-plane),
     * so a viewport over N overlays costs N requests per tile position.
     * WSI-Service serves ARBITRARY tiles in one request:
     * `/v3/files/batch/?paths=a,b&levels=…&xs=…&ys=…` (one entry per tile, any
     * slide, any level/position) answered by a ZIP of `t1.<ext>…tN.<ext>` in
     * request order, `tN.err` for an entry that failed. Format, quality,
     * channels, plugin and `z` are shared by the whole request.
     *
     * OpenSeadragon's ImageLoader stages jobs of `batchCompatible` sources into
     * one BatchImageJob (one `imageLoaderLimit` slot). Compatibility already
     * guarantees one service, one client and one query, so a batch is one request.
     */

    batchEnabled() {
        return !this._isVector && !this._multiplex && !this.multifetch
            && typeof this.tilesUrl === "string" && /\/slides$/i.test(this.tilesUrl)
            && !OpenSeadragon.RationaiStandaloneV3TileSource._batchUnsupported.has(this.tilesUrl);
    }

    /**
     * Same service, same HttpClient (the request goes through the bucket
     * source's client, so a layer behind another auth context never rides
     * along) and same shared query.
     */
    batchCompatible(other) {
        return other instanceof OpenSeadragon.RationaiStandaloneV3TileSource
            && other.batchEnabled()
            && other.tilesUrl === this.tilesUrl
            && other._qArgs === this._qArgs
            && other._zQuery() === this._zQuery()
            && other.resolveHttpClient() === this.resolveHttpClient();
    }

    batchMaxJobs() {
        // WSI-Service reads one batch's tiles in sequence, so large batches trade away
        // server parallelism. Measured against a live service with
        // imageLoaderLimit 6: 8 per batch loaded a 120-tile viewport ~45% faster
        // than single requests; 16 and 32 gained less. Also keeps the URL ~1.5 KB.
        return 8;
    }

    async downloadTileBatchStart(batchJob) {
        const Self = OpenSeadragon.RationaiStandaloneV3TileSource;
        const batched = [], refs = [];
        let tail;
        for (const job of batchJob?.jobs || []) {
            const ref = Self._batchRef(job);
            if (ref && (tail === undefined || ref.tail === tail)) {
                tail = ref.tail;
                batched.push(job);
                refs.push(ref);
            } else {
                // The job's OWN public entry point: an instance may have it patched
                // (synthetic preview level, `xopat-preview://`).
                job.source.downloadTileStart(job);
            }
        }
        if (batched.length < 2) {
            for (const job of batched) job.source.downloadTileStart(job);
            return;
        }

        const list = key => refs.map(r => r[key]).join(",");
        const url = `${this.tilesUrl.replace(/\/slides$/i, "/files")}/batch/` +
            `?paths=${refs.map(r => encodeURIComponent(r.id)).join(",")}` +
            `&levels=${list("level")}&xs=${list("x")}&ys=${list("y")}${tail}`;

        const record = { controller: new AbortController(), remaining: new Set(batched) };
        for (const job of batched) job.userData.__wsiBatch = record;

        let entries;
        try {
            const res = await this._fetch(url, { signal: record.controller.signal, maxRetries: 0 });
            ({ entries } = await window.unzipit.unzipRaw(await res.blob()));
        } catch (e) {
            const status = e?.statusCode ?? e?.response?.status;
            if (status === 404 || status === 405 || status === 501) {
                Self._batchUnsupported.add(this.tilesUrl);
                console.warn("RationaiStandaloneV3TileSource: WSI-Service has no /files/batch endpoint; " +
                    "falling back to one request per layer.", this.tilesUrl);
            }
            // Aborted jobs are settled already; the rest are re-requested singly.
            for (const job of batched) {
                delete job.userData.__wsiBatch;
                if (!job.__wsiSettled) job.source.downloadTileStart(job);
            }
            return;
        }

        const byName = new Map(entries.map(entry => [entry.name, entry]));
        await Promise.all(batched.map(async (job, i) => {
            delete job.userData.__wsiBatch;
            const name = [...byName.keys()].find(n => n.startsWith(`t${i + 1}.`));
            const ext = name?.slice(name.indexOf(".") + 1).toLowerCase();
            try {
                if (!name || ext === "err") {
                    const why = name ? await byName.get(name).text() : "missing from batch response";
                    return this._settleBatched(job, "fail", "Failed to fetch tile: " + why, null);
                }
                const blob = await byName.get(name).blob(Self._BATCH_MIME[ext]);
                if (blob.size) this._settleBatched(job, "finish", blob, null, job.source._dataFormat);
                else this._settleBatched(job, "fail", "Empty image response.", null);
            } catch (e) {
                this._settleBatched(job, "fail", "Failed to read batched tile: " + (e?.message ?? e), null);
            }
        }));
    }

    /**
     * `<tilesUrl>/tile/level/L/tile/X/Y?slide_id=<id><tail>` (the `getUrl` shape)
     * -> one batch entry. Read off `job.src` so the batch asks for exactly what
     * the single request would have; `tail` is the shared query.
     */
    static _batchRef(job) {
        const src = job?.src;
        if (typeof src !== "string" || !job.source?.batchEnabled?.() || !job.userData) return null;
        const m = src.match(/\/slides\/tile\/level\/(\d+)\/tile\/(\d+)\/(\d+)\?slide_id=([^&#]*)([^#]*)$/);
        if (!m) return null;
        let id;
        try { id = decodeURIComponent(m[4]); } catch (_) { id = m[4]; }
        // `paths` is comma-separated: an id holding a comma cannot be expressed.
        if (!id || id.includes(",")) return null;
        return { level: m[1], x: m[2], y: m[3], id, tail: m[5] };
    }

    /**
     * Settle a batched job at most once: BatchImageJob completes when its
     * children's finish/fail count reaches `jobs.length`, so a double settle
     * would complete it early and strand the other layers as loading.
     */
    _settleBatched(job, how, ...args) {
        if (job.__wsiSettled) return;
        job.__wsiSettled = true;
        job[how](...args);
    }

    downloadTileAbort(imageJob) {
        const record = imageJob?.userData?.__wsiBatch;
        if (record) {
            // The request is shared by the group: tear it down only once every
            // layer waiting on it has given up.
            imageJob.__wsiSettled = true;
            record.remaining.delete(imageJob);
            if (record.remaining.size === 0) record.controller.abort();
            return;
        }
        imageJob.userData?.abortController?.abort();
    }

    // Lazily installs the shared MVT worker pipeline on this WSI tile source.
    _ensureVectorPipeline() {
        if (this._vectorPipelineInitialized) {
            return true;
        }
        if (this._vectorPipelineFailed) {
            return false;
        }

        const AbstractMVT = OpenSeadragon.FlexRenderer?.AbstractMVTTileSource;
        if (!AbstractMVT) {
            return false;
        }

        if (!this.template || !this.scheme || this.extent == null) {
            console.error('RationaiStandaloneV3TileSource: cannot init vector pipeline — missing required fields',
                { template: this.template, scheme: this.scheme, extent: this.extent });
            this._vectorPipelineFailed = true;
            return false;
        }

        try {
            AbstractMVT.prototype._initVectorPipeline.call(this, {
                template:       this.template,
                scheme:         this.scheme,
                extent:         this.extent,
                style:          this.style || null,
                useNativeLines: this.useNativeLines,
                httpAdapter:    this.httpAdapter || null,
            });
        } catch (e) {
            console.error('RationaiStandaloneV3TileSource: vector pipeline init failed', e);
            this._vectorPipelineFailed = true;
            return false;
        }

        if (!this._worker || !this._pending) {
            console.error('RationaiStandaloneV3TileSource: vector pipeline incomplete after init',
                { worker: !!this._worker, pending: !!this._pending });
            this._vectorPipelineFailed = true;
            return false;
        }

        this._vectorPipelineInitialized = true;
        return true;
    }

    downloadTileStart(context) {
        if (this._isVector) {
            const AbstractMVT = OpenSeadragon.FlexRenderer?.AbstractMVTTileSource;

            if (!AbstractMVT || !this._ensureVectorPipeline()) {
                const message =
                    "RationaiStandaloneV3TileSource: MVT vector tiles require " +
                    "OpenSeadragon.FlexRenderer.AbstractMVTTileSource. " +
                    "Ensure flex-renderer.js is loaded.";

                if (typeof context.fail === "function") {
                    context.fail(message);
                } else {
                    context.finish?.(null, undefined, message);
                }
                return;
            }

            AbstractMVT.prototype.downloadTileStart.call(this, context);
            return;
        }

        this._rasterDownloadTileStart(context);
    }

    getTileHashKey(level, x, y, url, ajaxHeaders, postData) {
        level = this.maxLevel-level; //OSD assumes max level is biggest number, query vice versa,
        // NOTE: deliberately z-INDEPENDENT. Focal-plane switching swaps tile data
        // IN PLACE via the OSD invalidation pipeline (ViewerDepthController), so a
        // tile keeps ONE stable MAIN identity across planes. Visited/prefetched
        // planes are layered on top as extra per-tile cache records under
        // `z://<plane>/<originalCacheKey>` (see ViewerDepthController /
        // ZPlanePrefetcher), so revisits are served from memory; only uncached
        // planes refetch their `&z=` URL.
        return `${x}_${y}/${level}/${this.fileId}`;
    }
};
