// Fakes shared by the test files. Everything installed on globalThis is undone when the test ends.

export const jsonRes = (status, data, headers = {}) => Response.json(data, { status, headers });

export function stubGlobal(t, name, value) {
  const original = Object.getOwnPropertyDescriptor(globalThis, name);
  Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  t.after(() => (original ? Object.defineProperty(globalThis, name, original) : delete globalThis[name]));
}

/** Answers fetch calls from a queue of responses (or functions) and returns the log of calls. */
export function stubFetch(t, responses) {
  const calls = [];
  stubGlobal(t, 'fetch', async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', headers: init.headers || {}, body: init.body });
    const next = responses.shift();
    if (!next) throw new Error(`Unexpected fetch: ${url}`);
    return typeof next === 'function' ? next(url, init) : next;
  });
  return calls;
}

/** In-memory OPFS directory whose files only change when a writable is closed, like Chrome's. */
export function fakeOpfs() {
  const files = new Map();
  const notFound = () => Object.assign(new Error('NotFound'), { name: 'NotFoundError' });
  const dir = {
    async getFileHandle(name, { create = false } = {}) {
      if (!files.has(name) && !create) throw notFound();
      if (!files.has(name)) files.set(name, new Blob([]));
      return {
        async createWritable() {
          const chunks = [];
          return {
            async write(chunk) { chunks.push(chunk); },
            async close() { files.set(name, new Blob(chunks, { type: 'video/webm' })); }
          };
        },
        async getFile() { return files.get(name); }
      };
    },
    async removeEntry(name) {
      if (!files.delete(name)) throw notFound();
    }
  };
  return { getDirectory: async () => dir, files };
}
