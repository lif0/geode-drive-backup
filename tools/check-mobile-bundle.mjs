import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const bundle = readFileSync(new URL('../main.js', import.meta.url), 'utf8');
const mobileModules = { obsidian: new Proxy({}, { get: () => class {} }) };
const module = { exports: {} };
runInNewContext(bundle, {
  module,
  exports: module.exports,
  TextDecoder,
  TextEncoder,
  crypto: globalThis.crypto,
  /** @param {string} name */
  require(name) {
    if (name === 'obsidian') return mobileModules.obsidian;
    throw new Error(`Mobile loaded an unavailable module: ${name}`);
  },
});

const Plugin = Reflect.get(module.exports, 'default');
assert.equal(typeof Plugin, 'function');
const plugin = new Plugin();
plugin.app = {
  vault: {
    adapter: {
      list: async () => ({ files: ['note.md'], folders: [] }),
      stat: async () => ({ type: 'file', size: 12, mtime: 1 }),
    },
  },
};
plugin.device = { state: { partial: {} } };
const files = await plugin.createVaultIo().listFiles();
assert.equal(files.length, 1);
assert.equal(files[0].path, 'note.md');
