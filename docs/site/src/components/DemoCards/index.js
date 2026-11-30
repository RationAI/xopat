import React, {useEffect, useState} from 'react';
import useBaseUrl from '@docusaurus/useBaseUrl';
import DemoFrame from '@site/src/components/DemoFrame';

/**
 * One demo of a <DemoCards> set. Renders nothing itself: the set reads its
 * props for the card, and shows its children (any MDX content) under the
 * viewer while it is selected.
 *
 * @param {{id: string, title: string, summary?: string, group?: string, image?: string,
 *          config: object, tutorialConfig?: object}} props
 *   summary - one line on the card
 *   image - optional preview picture on top of the card, under `static/`
 *          (e.g. `/img/showcases/x.jpg`); the card is otherwise the same
 *   group - cards of one group are laid out under that group's label
 *   tutorialConfig - the same session with its tutorial starting right away;
 *          when given, a button reloads the demo with it
 */
export function DemoCard({children}) {
  return <>{children}</>;
}

/**
 * Cards that switch ONE live viewer below them — the one way every showcase
 * page with several demos presents them.
 *
 * A click on a card swaps the session; nothing opens or navigates. One viewer
 * per page keeps the browser within its WebGL budget (each viewer is a full
 * WebGL app, and several at once leave frames blank). Under the viewer only the
 * selected demo's action bar (tutorial, session, new tab) and its text.
 *
 * ```mdx
 * <DemoCards deployment="visualization">
 *   <DemoCard id="gradcam" title="GradCam" summary="…" config={…}>
 *     Markdown shown under the viewer while this demo is selected.
 *   </DemoCard>
 * </DemoCards>
 *
 * {/* or generated from a data array *\/}
 * <DemoCards deployment="visualization">
 *   {items.map((item) => (
 *     <DemoCard key={item.key} id={item.key} title={item.title} config={item.config}>{item.blurb}</DemoCard>
 *   ))}
 * </DemoCards>
 * ```
 *
 * `#<id>` in the page URL selects that demo.
 *
 * @param {{deployment?: string, height?: string, scale?: number, children: React.ReactNode}} props
 */
export default function DemoCards({deployment = null, height = '640px', scale = 0.75, children}) {
  const demos = React.Children.toArray(children)
    .filter((child) => React.isValidElement(child) && child.props.config)
    .map((child) => child.props);
  const [activeId, setActiveId] = useState(demos[0]?.id);
  // Id of the demo currently reloaded with its tutorial, if any.
  const [tutorialFor, setTutorialFor] = useState(null);

  // Deep link, read once after hydration.
  useEffect(() => {
    let fromHash;
    try {
      fromHash = decodeURIComponent(window.location.hash.slice(1));
    } catch {
      return; // malformed fragment (e.g. `#%`): keep the first demo
    }
    if (demos.some((demo) => demo.id === fromHash)) setActiveId(fromHash);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const active = demos.find((demo) => demo.id === activeId) || demos[0];
  if (!active) return null;

  const select = (id) => {
    setTutorialFor(null);
    setActiveId(id);
    window.history.replaceState(null, '', `#${encodeURIComponent(id)}`);
  };

  const tutorialRunning = Boolean(active.tutorialConfig && tutorialFor === active.id);
  const restartTutorial = () => {
    // The same session twice is the same iframe URL, which would not reload:
    // drop the tutorial variant for one render first, then bring it back.
    setTutorialFor(null);
    setTimeout(() => setTutorialFor(active.id), 0);
  };

  const withImages = demos.some((demo) => demo.image);
  // Groups in the order they first appear; demos without one form a single
  // unlabelled group.
  const groups = [];
  for (const demo of demos) {
    const name = demo.group || '';
    let group = groups.find((g) => g.name === name);
    if (!group) groups.push(group = {name, demos: []});
    group.demos.push(demo);
  }

  return (
    <div>
      <div role="tablist" aria-label="Demos" style={{marginBottom: '1rem'}}>
        {groups.map((group) => (
          <div
            key={group.name}
            style={{display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '0.5rem', marginBottom: '0.5rem'}}>
            {group.name && (
              <div style={{flex: '0 0 9rem', fontSize: '0.8rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em', color: 'var(--ifm-color-emphasis-700)'}}>
                {group.name}
              </div>
            )}
            {/* Picture cards share a grid; text-only cards are as wide as their text. */}
            <div style={withImages
              ? {flex: '1 1 100%', display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(12rem, 1fr))', gap: '0.75rem'}
              : {flex: '1 1 0', display: 'flex', flexWrap: 'wrap', gap: '0.5rem'}}>
              {group.demos.map((demo) => (
                <Card key={demo.id} demo={demo} selected={demo.id === active.id} onSelect={() => select(demo.id)} />
              ))}
            </div>
          </div>
        ))}
      </div>
      <DemoFrame
        config={tutorialRunning ? active.tutorialConfig : active.config}
        sourceConfig={active.config}
        deployment={deployment}
        height={height}
        scale={scale}
        actions={active.tutorialConfig && (
          <button type="button" className="button button--sm button--outline button--primary" onClick={restartTutorial}>
            ↺ Restart tutorial
          </button>
        )}
      />
      {active.children}
    </div>
  );
}

function Card({demo, selected, onSelect}) {
  const image = useBaseUrl(demo.image || '');
  return (
    <button
      type="button"
      role="tab"
      id={demo.id}
      aria-selected={selected}
      onClick={onSelect}
      className="card"
      style={{
        textAlign: 'left',
        cursor: 'pointer',
        padding: 0,
        overflow: 'hidden',
        font: 'inherit',
        color: 'inherit',
        border: `2px solid ${selected ? 'var(--ifm-color-primary)' : 'var(--ifm-color-emphasis-300)'}`,
        boxShadow: selected ? '0 0 0 3px var(--ifm-color-primary-lightest)' : 'none',
      }}>
      {demo.image && (
        <img src={image} alt="" loading="lazy" style={{display: 'block', width: '100%', aspectRatio: '2 / 1', objectFit: 'cover'}} />
      )}
      <div style={{padding: '0.5rem 0.75rem'}}>
        <div style={{fontWeight: 700}}>{demo.title}</div>
        {demo.summary && <div style={{fontSize: '0.875rem', color: 'var(--ifm-color-emphasis-700)'}}>{demo.summary}</div>}
      </div>
    </button>
  );
}
