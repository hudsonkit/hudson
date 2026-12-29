import { HudsonKitLockup } from 'hudsonkit';
import { InlineDraftingToolbar } from '@/marketing/lib/fx/InlineDraftingToolbar';
import { REPOSITORY_URL } from '@/site/seo';

export function SiteHeader() {
  return (
    <header className="hk-header">
      <div className="hk-wrap hk-header__bar">
        <a href="#hero" className="hk-header__brand" aria-label="HudsonKit, top of page">
          <HudsonKitLockup markSize={20} gap={10} />
        </a>
        <InlineDraftingToolbar className="hk-header__tools" />
        <nav className="hk-header__nav" aria-label="Main">
          <a href="#contract" className="hk-header__opt">How it works</a>
          <a href="#desktop" className="hk-header__opt">Desktop</a>
          <a href="#gallery" className="hk-header__opt">Apps</a>
          <a href="/docs">Docs</a>
          <a href={REPOSITORY_URL} target="_blank" rel="noopener noreferrer" className="hk-header__opt">GitHub</a>
          <a href="https://app.hudsonkit.com" target="_blank" rel="noopener noreferrer" className="hk-button hk-button--small">
            Open workspace
          </a>
        </nav>
      </div>
    </header>
  );
}
