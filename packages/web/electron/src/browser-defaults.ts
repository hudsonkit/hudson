// Defaults shared by the main half (installBrowser) and the page half
// (browserTabApp), so an app that takes both defaults needs no other setup.

/** The id of the ready-made browser tab app, and the app `installBrowser` opens pages in. */
export const BROWSER_TAB_APP_ID = 'hudson.browser';

/** The partition browser tabs use unless the app names another. Inside the guest policy's `persist:hudson-` prefix. */
export const DEFAULT_BROWSER_PARTITION = 'persist:hudson-browser';
