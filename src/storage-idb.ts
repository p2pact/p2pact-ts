// IdbStorage: a node's state in IndexedDB (browsers). The node reads and writes synchronously,
// so the whole database is loaded into memory when it is opened, and writes go to IndexedDB
// behind (flush() waits for them). One database per identity: give each its own name.
import { MemoryStorage } from "./storage.js";

const STORE = "files";
// CryptoKey objects (non-extractable keys, webkeys.ts) cannot be turned into bytes: their own store
const KEYS = "keys";

function wrap<T>(r: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

/** IdbBlockedError: the database cannot be upgraded because another tab still holds it open
 * (an older version of the code, which does not close on a version change). */
export class IdbBlockedError extends Error {
  constructor(message = "the database is held open by another tab: close the other Nomad Code tabs and reload") {
    super(message);
    this.name = "IdbBlockedError";
  }
}

export class IdbStorage extends MemoryStorage {
  private pending: Promise<void> = Promise.resolve();
  private failed?: unknown;

  private constructor(private db: IDBDatabase) {
    super();
  }

  /** open opens (or creates) the database `name` and loads what it holds. idb defaults to the
   * global indexedDB. */
  static async open(name: string, idb: IDBFactory = globalThis.indexedDB, o: { blockedMs?: number } = {}): Promise<IdbStorage> {
    const req = idb.open(name, 2);
    req.onupgradeneeded = () => {
      for (const n of [STORE, KEYS]) if (!req.result.objectStoreNames.contains(n)) req.result.createObjectStore(n);
    };
    // an upgrade waits for the other tabs' connections to close: ours close on a version change,
    // an old tab's do not. Wait a few seconds, then say so instead of hanging for ever.
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let dead = false;
      req.onblocked = () => {
        timer ??= setTimeout(() => {
          dead = true;
          reject(new IdbBlockedError());
        }, o.blockedMs ?? 5000);
      };
      req.onsuccess = () => {
        clearTimeout(timer);
        if (dead) req.result.close(); // it came after we gave up
        else resolve(req.result);
      };
      req.onerror = () => {
        clearTimeout(timer);
        reject(req.error);
      };
    });
    db.onversionchange = () => db.close();
    const s = new IdbStorage(db);
    await s.reload();
    return s;
  }

  /** reload reads the files again (another tab may have written since). */
  async reload(): Promise<void> {
    await this.pending;
    const store = this.db.transaction(STORE, "readonly").objectStore(STORE);
    const [keys, values] = await Promise.all([wrap(store.getAllKeys()), wrap(store.getAll())]);
    this.files.clear();
    keys.forEach((k, i) => this.files.set(String(k), new Uint8Array(values[i] as ArrayBuffer | Uint8Array)));
  }

  /** putObjectIfAbsent stores value under name unless something is there, in one transaction (two
   * tabs creating the same key agree on one); it returns what is stored. */
  async putObjectIfAbsent(name: string, value: unknown): Promise<unknown> {
    await this.pending;
    const tx = this.db.transaction(KEYS, "readwrite");
    const store = tx.objectStore(KEYS);
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
    const have = await wrap(store.get(name));
    if (have !== undefined) {
      await done;
      return have;
    }
    store.put(value, name);
    await done;
    return value;
  }

  /** commitSealed writes a sealed blob (or removes it; null name: no blob) and the `sealed`
   * record in ONE transaction, and only if that record is still `expect` (compared as JSON): a
   * tab that lost the race gets false and goes again with the newer counter. */
  async commitSealed(name: string | null, blob: Uint8Array | null, expect: unknown, meta: unknown): Promise<boolean> {
    await this.pending;
    const tx = this.db.transaction([STORE, KEYS], "readwrite");
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
    const cur = await wrap(tx.objectStore(KEYS).get("sealed"));
    if (JSON.stringify(cur ?? null) !== JSON.stringify(expect ?? null)) {
      tx.abort();
      await done.catch(() => {});
      return false;
    }
    if (name !== null) {
      if (blob) tx.objectStore(STORE).put(new Uint8Array(blob), name);
      else tx.objectStore(STORE).delete(name);
    }
    tx.objectStore(KEYS).put(meta, "sealed");
    await done;
    if (name !== null) {
      if (blob) this.files.set(name, new Uint8Array(blob));
      else this.files.delete(name);
    }
    return true;
  }

  private put(op: (store: IDBObjectStore) => void): void {
    this.pending = this.pending.then(
      () =>
        new Promise<void>((resolve) => {
          const tx = this.db.transaction(STORE, "readwrite");
          op(tx.objectStore(STORE));
          tx.oncomplete = () => resolve();
          tx.onerror = tx.onabort = () => {
            this.failed = tx.error;
            resolve();
          };
        }),
    );
  }

  override write(name: string, data: Uint8Array): void {
    super.write(name, data);
    const copy = new Uint8Array(data);
    this.put((s) => s.put(copy, name));
  }

  override remove(name: string): void {
    super.remove(name);
    this.put((s) => s.delete(name));
  }

  /** getObject reads a stored object (a CryptoKey, a record of them) by name. */
  async getObject(name: string): Promise<unknown> {
    await this.pending;
    return wrap(this.db.transaction(KEYS, "readonly").objectStore(KEYS).get(name));
  }

  /** putObject stores an object by structured clone; it resolves when durable. */
  async putObject(name: string, value: unknown): Promise<void> {
    await this.pending;
    const tx = this.db.transaction(KEYS, "readwrite");
    tx.objectStore(KEYS).put(value, name);
    await new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  }

  /** flush resolves when every write so far is in the database; it rejects if one failed. */
  async flush(): Promise<void> {
    await this.pending;
    if (this.failed) {
      const e = this.failed;
      this.failed = undefined;
      throw e;
    }
  }

  close(): void {
    this.db.close();
  }

  /** destroy deletes the database (forgetting the identity). */
  static async destroy(name: string, idb: IDBFactory = globalThis.indexedDB): Promise<void> {
    await wrap(idb.deleteDatabase(name) as unknown as IDBRequest<undefined>);
  }
}
