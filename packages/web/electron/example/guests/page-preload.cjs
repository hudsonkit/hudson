// The preload a host page asks for on a <webview>. The guest policy must drop it.
require('electron').contextBridge.exposeInMainWorld('__pagePreload', true);
