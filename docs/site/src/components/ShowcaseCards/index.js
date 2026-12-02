import React from 'react';
import Link from '@docusaurus/Link';
import useBaseUrl from '@docusaurus/useBaseUrl';

/**
 * A grid of cards linking to showcase pages — the Showcases overview.
 *
 * Same card look as the demo switcher (`DemoCards`), but a card navigates
 * instead of swapping a viewer.
 *
 * @param {{items: {to: string, title: string, text?: string, image?: string, badge?: string}[]}} props
 *   to    - docs route or relative link of the page
 *   image - optional preview picture under `static/` (e.g. `/img/showcases/x.jpg`)
 *   badge - optional short label in the corner (e.g. "local only")
 */
export default function ShowcaseCards({items}) {
  return (
    <div style={{display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(14rem, 1fr))', gap: '0.75rem', margin: '1rem 0 1.5rem'}}>
      {items.map((item) => <ShowcaseCard key={item.to} item={item} />)}
    </div>
  );
}

function ShowcaseCard({item}) {
  const image = useBaseUrl(item.image || '');
  return (
    <Link
      to={item.to}
      className="card"
      style={{
        position: 'relative',
        overflow: 'hidden',
        color: 'inherit',
        textDecoration: 'none',
        border: '2px solid var(--ifm-color-emphasis-300)',
      }}>
      {item.image && (
        <img src={image} alt="" loading="lazy" style={{display: 'block', width: '100%', aspectRatio: '2 / 1', objectFit: 'cover'}} />
      )}
      {item.badge && (
        <span className="badge badge--secondary" style={{position: 'absolute', top: '0.5rem', right: '0.5rem'}}>{item.badge}</span>
      )}
      <div style={{padding: '0.5rem 0.75rem 0.75rem'}}>
        <div style={{fontWeight: 700}}>{item.title}</div>
        {item.text && <div style={{fontSize: '0.875rem', color: 'var(--ifm-color-emphasis-700)'}}>{item.text}</div>}
      </div>
    </Link>
  );
}
