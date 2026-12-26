// Lagring på telefonen. IndexedDB används eftersom långa turer inte får plats i localStorage.
// Safari kan neka eller tappa kopplingen, t.ex. vid start eller efter en stund i bakgrunden.
// Då öppnas den på nytt i stället för att alla senare sparningar misslyckas.
let connection = null;

function open() {
  if (connection) return connection;
  const mine = connection = new Promise((resolve, reject) => {
    const req = indexedDB.open('ostkakan', 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('routes', { keyPath: 'id' });
      req.result.createObjectStore('rides', { keyPath: 'id' });
    };
    req.onsuccess = () => {
      req.result.onclose = () => { if (connection === mine) connection = null; };
      resolve(req.result);
    };
    req.onerror = () => reject(req.error);
  });
  return mine;
}

async function attempt(store, mode, action) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const req = action(tx.objectStore(store));
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = tx.onabort = () => reject(tx.error ?? req.error);
  });
}

const RETRY_AFTER = [200, 1000, 3000];

async function run(store, mode, action) {
  for (let n = 0; ; n++) {
    try {
      return await attempt(store, mode, action);
    } catch (e) {
      if (n === RETRY_AFTER.length || e?.name === 'QuotaExceededError') throw e;
      const old = connection;
      connection = null;
      old?.then(db => db.close(), () => {});
      await new Promise(r => setTimeout(r, RETRY_AFTER[n]));
    }
  }
}
export const all = store => run(store, 'readonly', s => s.getAll());
export const put = (store, value) => run(store, 'readwrite', s => s.put(value));
export const remove = (store, id) => run(store, 'readwrite', s => s.delete(id));
