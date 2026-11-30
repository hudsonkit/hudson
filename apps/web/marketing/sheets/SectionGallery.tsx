import { APPS } from './Sheet05Apps';

const PLATFORM: Record<string, string> = { ios: 'iOS', macos: 'macOS', web: 'Web' };
const platforms = (tag: string) => tag.split(' · ').map(t => PLATFORM[t] ?? t).join(', ');

export function SectionGallery() {
  return (
    <section id="gallery" className="hk-section">
      <div className="hk-wrap">
        <div className="hk-split">
          <h2 className="hk-title">
            Four apps, <em>one</em> kit.
          </h2>
          <p className="hk-lede">
            Each ships independently, with its own brand, its own scope, and its own audience. They share Hudson the way print designers share a type system: identical bones, distinct identities.
          </p>
        </div>
        <ul className="hk-apps">
          {APPS.map(app => (
            <li key={app.id} className="hk-app">
              {/* Plain <img>: the static export has no image optimizer. */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={app.icon} alt="" width={72} height={72} loading="lazy" />
              <div className="hk-app__name">
                <h3>
                  <a href={app.href} target="_blank" rel="noopener noreferrer">{app.name}</a>
                </h3>
                <span>{platforms(app.tag)}</span>
              </div>
              <div className="hk-app__text">
                <p className="hk-app__lede">{app.lede}</p>
                <p>{app.body}</p>
              </div>
              <div className="hk-app__links">
                {app.source && <a href={app.source} target="_blank" rel="noopener noreferrer">Source</a>}
                <span aria-hidden className="hk-app__go">
                  <svg width="18" height="18" viewBox="0 0 18 18" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round"><path d="M5 13 13 5M6.5 5H13v6.5" /></svg>
                </span>
              </div>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
