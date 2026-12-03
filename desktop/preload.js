// The only doors from the window to the computer: everything goes through main.js's handlers.
const { contextBridge, ipcRenderer } = require('electron');

const call = (name) => (...args) => ipcRenderer.invoke(name, ...args);
contextBridge.exposeInMainWorld('pc', {
  phones: { list: call('phones:list'), scan: call('phones:scan'), add: call('phones:add'), password: call('phones:password'),
    rename: call('phones:rename'), forget: call('phones:forget') },
  api: call('api'),
  record: { start: call('record:start'), stop: call('record:stop'), status: call('record:status') },
  library: { list: call('library:list'), folder: call('library:folder'), open: call('library:open'), choose: call('library:choose'),
    reveal: call('library:reveal'), trash: call('library:trash'), rename: call('library:rename') },
  copy: call('copy'),
  rtsp: call('rtsp'),
  live: { start: call('live:start'), stop: call('live:stop') },
  program: { url: call('program:url'), frame: (buf) => ipcRenderer.send('program:frame', buf) },
  take: { open: call('take:open'), chunk: call('take:chunk'), close: call('take:close') },
  sources: { list: call('sources:list'), save: call('sources:save') },
  chooseFiles: call('files:choose'),
  pictures: { save: call('pictures:save'), list: call('pictures:list'), folder: call('pictures:folder'), reveal: call('pictures:reveal'), trash: call('pictures:trash') },
  stop: { projects: call('stop:projects'), frames: call('stop:frames'), add: call('stop:add'), remove: call('stop:remove'), reveal: call('stop:reveal'), export: call('stop:export') },
  on: (event, cb) => ipcRenderer.on(event, (_e, data) => cb(data)),
});
