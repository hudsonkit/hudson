// The preload main chooses for every guest. It runs instead of anything the page asks for.
require('electron').contextBridge.exposeInMainWorld('__hudsonGuest', { preload: 'main' });
