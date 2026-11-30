import { HudsonKitLockup } from 'hudsonkit';
import { REPOSITORY_URL } from '@/site/seo';

const COLS: { h: string; links: [string, string][] }[] = [
  {
    h: 'Project',
    links: [
      ['GitHub', REPOSITORY_URL],
      ['Releases', `${REPOSITORY_URL}/releases`],
      ['Roadmap', `${REPOSITORY_URL}/issues`],
      ['Workspace', 'https://app.hudsonkit.com'],
    ],
  },
  {
    h: 'Docs',
    links: [
      ['Quickstart', '/docs/quickstart'],
      ['Building apps', '/docs/building-apps'],
      ['Voice and AI', '/docs/voice'],
      ['API', '/docs/api'],
    ],
  },
  {
    h: 'Apps',
    links: [
      ['Talkie', 'https://talkie.to'],
      ['OpenScout', 'https://openscout.app'],
      ['Linea', 'https://lineareads.com'],
      ['Lattices', 'https://lattices.dev'],
      ['Vox', 'https://github.com/arach/vox'],
    ],
  },
  {
    h: 'Legal',
    links: [
      ['License (Apache 2.0)', '/license'],
      ['Contributing', `${REPOSITORY_URL}/blob/main/CONTRIBUTING.md`],
      ['Security', `${REPOSITORY_URL}/security`],
    ],
  },
];

export function SiteFooter() {
  return (
    <footer className="hk-footer">
      <div className="hk-wrap">
        <div className="hk-footer__close">
          <p className="hk-title">
            Build what makes the product <em>distinct</em>. Keep the workspace solved.
          </p>
          <div className="hk-footer__cta">
            <a className="hk-button hk-button--light" href="https://app.hudsonkit.com" target="_blank" rel="noopener noreferrer">
              Open the workspace
            </a>
            <a className="hk-button hk-button--line" href="/docs/quickstart">
              Read the quickstart
            </a>
          </div>
        </div>
        <div className="hk-footer__cols">
          <HudsonKitLockup markSize={22} gap={10} />
          {COLS.map(col => (
            <nav key={col.h} aria-label={col.h}>
              <h2>{col.h}</h2>
              <ul>
                {col.links.map(([label, href]) => (
                  <li key={label}>
                    <a href={href} {...(href.startsWith('http') ? { target: '_blank', rel: 'noopener noreferrer' } : {})}>
                      {label}
                    </a>
                  </li>
                ))}
              </ul>
            </nav>
          ))}
        </div>
      </div>
    </footer>
  );
}
