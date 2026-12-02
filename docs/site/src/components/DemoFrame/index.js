import React, {useEffect, useId, useState, useSyncExternalStore} from 'react';
import Link from '@docusaurus/Link';
import CodeBlock from '@theme/CodeBlock';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';

// Page-wide registry of embedded viewers. Every viewer is a full xOpat app
// with its own WebGL context and tile streams, so several booting at once
// exhaust the browser's context budget and the image server — frames further
// down the page stay blank. A page with one demo starts it right away; on a
// page with several, each waits for a click and starting one stops the other.
let registry = {frames: [], active: null};
const listeners = new Set();

function setRegistry(next) {
  registry = next;
  listeners.forEach((listener) => listener());
}

function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function useDemoSlot(id, enabled) {
  useEffect(() => {
    if (!enabled) return undefined;
    setRegistry({...registry, frames: [...registry.frames, id]});
    return () => setRegistry({
      frames: registry.frames.filter((frame) => frame !== id),
      active: registry.active === id ? null : registry.active,
    });
  }, [id, enabled]);

  const {frames, active} = useSyncExternalStore(subscribe, () => registry, () => registry);
  const running = active === id || (frames.length === 1 && frames[0] === id);
  const start = () => setRegistry({...registry, active: id});
  return {running, start, shared: frames.length > 1};
}

// Logical width the embedded viewer always gets (its mobile layout starts below
// `maxMobileWidthPx` = 900 px), and the box width under which the reader is on
// a phone and the mobile layout is what they should see.
const DESKTOP_WIDTH = 1000;
const PHONE_WIDTH = 400;

/**
 * Embeds the live xOpat demo viewer configured via the DEMO_URL environment
 * variable (siteConfig.customFields.demoUrl). Until the demo deployment
 * exists, renders an informational notice instead.
 *
 * @param {{path?: string, height?: string, config?: object|null, scale?: number}} props
 *   path   - appended to the demo base URL (e.g. a session query string)
 *   height - CSS height of the visible frame
 *   config - xOpat session config object; serialized onto the URL hash so the
 *            viewer parses it locally (no POST redirect). Takes precedence over
 *            `path` when provided.
 *   actions - extra buttons for the action bar under the frame (e.g. a
 *            tutorial restart). The bar always ends with "View session
 *            configuration" (when there is a session) and "Open in new tab",
 *            all in one style.
 *   sourceConfig - the session "View session configuration" shows, when it
 *            differs from the one running (default `config`).
 *   deployment - named deployment of the demo instance to run the session in
 *            (env/parts/demo/showcases.json), sent as `?deployment=`. It is a
 *            property of the embed, not of the session, so the session shown
 *            to readers stays portable to any server.
 *   scale  - zoom-out factor (0 < scale <= 1). The iframe is rendered at a
 *            `1/scale` larger logical viewport and scaled down with CSS, so the
 *            viewer sees a wider/taller window and stays in desktop layout
 *            (avoids the cramped mobile menus in the narrow docs column).
 *            A narrow box zooms out further on its own, so the viewer never
 *            drops below DESKTOP_WIDTH logical pixels (except on phones).
 *   showSource - offer "View session configuration" in the action bar.
 *   localSetup - commands that make this demo runnable locally. Passing it
 *            declares that the session names data only a local fixture server
 *            resolves, so the public deployment cannot render it: the frame is
 *            replaced by those commands plus the session, rather than an iframe
 *            that boots a viewer and then shows nothing.
 */
export default function DemoFrame({
  path = '',
  height = '80vh',
  config = null,
  scale = 1,
  showSource = true,
  localSetup = null,
  deployment = null,
  actions = null,
  sourceConfig = null,
}) {
  const {siteConfig} = useDocusaurusContext();
  const demoUrl = siteConfig.customFields.demoUrl;

  // The embedded viewer is heavy (full xOpat app + WSI tile streams + WebGL).
  // Track load so we can show a placeholder instead of an empty box until the
  // iframe fires `onLoad`. Combined with `loading="lazy"` below, a demo that is
  // scrolled off-screen doesn't boot at all until the reader reaches it.
  const [isLoaded, setIsLoaded] = useState(false);
  // Whether the session JSON is unfolded under the action bar.
  const [sourceOpen, setSourceOpen] = useState(false);
  const {running, start, shared} = useDemoSlot(useId(), Boolean(demoUrl) && !localSetup);

  // Keep exactly one trailing slash on the base so the viewer URL reads
  // `.../xopatv3/#<config>` (the deployment expects the trailing slash).
  // The deployment goes into the query, which the server reads on the first
  // request — the session itself never names it.
  const base = (demoUrl || '').replace(/\/+$/, '') + '/';
  const computedPath = config
    ? (deployment ? `?deployment=${encodeURIComponent(deployment)}` : '')
      + '#' + encodeURIComponent(JSON.stringify(config))
    : path;
  const src = base + computedPath;

  // A stopped viewer is unmounted, so a restart boots it from scratch; a new
  // session (a gallery switching examples) boots a new iframe the same way.
  useEffect(() => {
    setIsLoaded(false);
  }, [running, src]);

  // Width of the box the viewer is shown in. The viewer switches to its mobile
  // layout below `maxMobileWidthPx` (900 px) and hides the Layers panel behind
  // a bottom bar, so the frame is zoomed out until the viewer gets at least
  // DESKTOP_WIDTH logical pixels — whatever the reader's window width.
  const [box, setBox] = useState(null);
  const [boxWidth, setBoxWidth] = useState(0);
  useEffect(() => {
    if (!box || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(([entry]) => setBoxWidth(entry.contentRect.width));
    observer.observe(box);
    return () => observer.disconnect();
  }, [box]);


  // Two reasons an iframe would be dishonest, and they are separate questions:
  // there is no deployment to point at, or there is one but it cannot serve
  // this session's data.
  if (!demoUrl) {
    return (
      <div className="alert alert--info" role="alert">
        The live demo is not available yet. You can run xOpat locally instead
        — see the{' '}
        <Link to="/generated/getting-started/quick-start">Quick Start</Link>{' '}
        guide.
      </div>
    );
  }

  if (localSetup) {
    return (
      <>
        <div className="alert alert--info" role="alert">
          This demo reads fixture data that only a local file server resolves,
          so it cannot run on the hosted demo. Reproduce it in five commands:
        </div>
        <CodeBlock language="bash">{localSetup.join('\n')}</CodeBlock>
        {config && <CodeBlock language="json" title="xOpat session">{JSON.stringify(config, null, 2)}</CodeBlock>}
      </>
    );
  }

  const heightCss = typeof height === 'number' ? `${height}px` : height;
  // On a phone-sized box the mobile layout is the right one; elsewhere never
  // let the viewer fall below the desktop breakpoint.
  const requested = scale > 0 && scale < 1 ? scale : 1;
  const effectiveScale = boxWidth >= PHONE_WIDTH
    ? Math.min(requested, boxWidth / DESKTOP_WIDTH)
    : requested;
  const zoom = effectiveScale < 1;

  // Shared iframe attributes. `loading="lazy"` defers booting the viewer until
  // it is near the viewport; `onLoad` reveals it (and hides the placeholder).
  // Each iframe is keyed by `src`: a new session must be a new iframe, since
  // changing only the hash of an existing one would not reload the viewer.
  const iframeProps = {
    src,
    title: 'xOpat live demo',
    allow: 'fullscreen',
    loading: 'lazy',
    onLoad: () => setIsLoaded(true),
  };
  const revealStyle = {
    opacity: isLoaded ? 1 : 0,
    transition: 'opacity 0.3s ease',
  };

  // Container clips the oversized iframe to the visible box; when zoomed the
  // iframe is rendered `1/scale` larger then scaled back down from the top-left
  // corner. The element tree is the same at every width — only styles change —
  // so crossing a size threshold never remounts (reloads) the viewer.
  const inner = (
    <div style={{width: '100%', height: heightCss, overflow: 'hidden'}}>
      <iframe
        key={src}
        {...iframeProps}
        style={zoom ? {
          width: `${100 / effectiveScale}%`,
          height: `calc(${heightCss} / ${effectiveScale})`,
          border: 0,
          transform: `scale(${effectiveScale})`,
          transformOrigin: '0 0',
          ...revealStyle,
        } : {width: '100%', height: heightCss, border: 0, display: 'block', ...revealStyle}}
      />
    </div>
  );

  const idle = (
    <div
      style={{
        position: 'absolute',
        inset: 0,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: '0.75rem',
        padding: '1rem',
        textAlign: 'center',
        color: 'var(--ifm-color-emphasis-700)',
      }}>
      <button type="button" className="button button--primary button--lg" onClick={start}>
        ▶ Start live demo
      </button>
      {shared && (
        <span style={{fontSize: '0.875rem'}}>
          One demo runs at a time — starting this one stops the other.
        </span>
      )}
    </div>
  );

  const frame = (
    <div
      ref={setBox}
      style={{
        position: 'relative',
        width: '100%',
        height: heightCss,
        background: 'var(--ifm-background-surface-color)',
        borderRadius: 'var(--ifm-global-radius)',
        overflow: 'hidden',
      }}>
      {running ? inner : idle}
      {running && !isLoaded && (
        <div
          role="status"
          aria-live="polite"
          style={{
            position: 'absolute',
            inset: 0,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: '0.75rem',
            color: 'var(--ifm-color-emphasis-700)',
            pointerEvents: 'none',
          }}>
          {/* Self-contained SMIL spinner — no extra CSS file/keyframes needed. */}
          <svg width="40" height="40" viewBox="0 0 50 50" aria-hidden="true"
               style={{color: 'var(--ifm-color-primary)'}}>
            <circle cx="25" cy="25" r="20" fill="none" stroke="currentColor"
                    strokeWidth="5" strokeLinecap="round" strokeDasharray="90 60">
              <animateTransform attributeName="transform" type="rotate"
                                from="0 25 25" to="360 25 25" dur="1s"
                                repeatCount="indefinite" />
            </circle>
          </svg>
          <span>Loading demo…</span>
        </div>
      )}
    </div>
  );

  const shown = showSource ? (sourceConfig || config) : null;
  const action = 'button button--sm button--outline button--primary';
  return (
    <>
      {frame}
      {/* One row of same-styled actions under every demo. */}
      <div style={{display: 'flex', flexWrap: 'wrap', gap: '0.5rem', margin: '0.5rem 0 1rem'}}>
        {actions}
        {shown && (
          <button type="button" className={action} aria-expanded={sourceOpen} onClick={() => setSourceOpen(!sourceOpen)}>
            {'{ } '}{sourceOpen ? 'Hide session configuration' : 'View session configuration'}
          </button>
        )}
        <a className={action} href={src} target="_blank" rel="noopener noreferrer">
          ↗ Open in new tab
        </a>
      </div>
      {shown && sourceOpen && (
        <CodeBlock language="json" title="xOpat session">{JSON.stringify(shown, null, 2)}</CodeBlock>
      )}
    </>
  );
}
