/* ============================================================
 * 元数据 IndexedDB（KBMetaDB）
 * 独立于 VideoKnowledgeDB，避免影响现有数据库版本与数据。
 * 存储：
 *   kv        —— 分类等需要摆脱 localStorage 配额限制的数据（键值对）
 *   snapshots —— 关系图谱快照（自增主键）
 *   vectors   —— 语义向量缓存（实验功能，keyPath: id）
 * 全部接口幂等、失败静默降级（返回 null / false），绝不阻塞主流程。
 * ============================================================ */

class KBMetaDatabase {
    constructor() {
        this.dbName = 'KBMetaDB';
        this.version = 1;
        this.db = null;
        this._ready = null;
    }

    init() {
        if (this._ready) return this._ready;
        this._ready = new Promise((resolve, reject) => {
            let req;
            try {
                req = indexedDB.open(this.dbName, this.version);
            } catch (e) {
                reject(e);
                return;
            }
            req.onupgradeneeded = (event) => {
                const db = event.target.result;
                if (!db.objectStoreNames.contains('kv')) {
                    db.createObjectStore('kv');
                }
                if (!db.objectStoreNames.contains('snapshots')) {
                    db.createObjectStore('snapshots', { autoIncrement: true });
                }
                if (!db.objectStoreNames.contains('vectors')) {
                    db.createObjectStore('vectors', { keyPath: 'id' });
                }
            };
            req.onsuccess = () => {
                this.db = req.result;
                resolve(this.db);
            };
            req.onerror = () => reject(req.error);
        });
        return this._ready;
    }

    _run(storeName, mode, action) {
        return this.init().then((db) => new Promise((resolve, reject) => {
            let request;
            try {
                const tx = db.transaction([storeName], mode);
                const store = tx.objectStore(storeName);
                request = action(store);
                tx.oncomplete = () => resolve(request ? request.result : undefined);
                tx.onerror = () => reject(tx.error);
                tx.onabort = () => reject(tx.error || new Error('事务中止'));
            } catch (e) {
                reject(e);
            }
        }));
    }

    /* ---------- kv ---------- */

    kvGet(key) {
        return this._run('kv', 'readonly', (store) => store.get(key))
            .catch(() => undefined);
    }

    kvSet(key, value) {
        return this._run('kv', 'readwrite', (store) => store.put(value, key))
            .then(() => true)
            .catch((e) => {
                console.warn('[KBMetaDB] kvSet 失败:', key, e);
                return false;
            });
    }

    kvDelete(key) {
        return this._run('kv', 'readwrite', (store) => store.delete(key))
            .then(() => true)
            .catch(() => false);
    }

    /* ---------- snapshots ---------- */

    putSnapshot(data) {
        const record = Object.assign({ savedAt: Date.now() }, data);
        return this._run('snapshots', 'readwrite', (store) => store.put(record))
            .catch((e) => {
                console.warn('[KBMetaDB] 快照保存失败:', e);
                return null;
            });
    }

    getAllSnapshots() {
        return this._run('snapshots', 'readonly', (store) => store.getAll())
            .then((list) => (Array.isArray(list) ? list.sort((a, b) => (b.savedAt || 0) - (a.savedAt || 0)) : []))
            .catch(() => []);
    }

    getSnapshot(id) {
        return this._run('snapshots', 'readonly', (store) => store.get(id))
            .catch(() => null);
    }

    deleteSnapshot(id) {
        return this._run('snapshots', 'readwrite', (store) => store.delete(id))
            .then(() => true)
            .catch(() => false);
    }

    /* ---------- vectors（语义向量缓存，实验功能用） ---------- */

    vectorGet(id) {
        return this._run('vectors', 'readonly', (store) => store.get(id))
            .catch(() => null);
    }

    vectorPut(record) {
        return this._run('vectors', 'readwrite', (store) => store.put(record))
            .then(() => true)
            .catch(() => false);
    }

    vectorGetAll() {
        return this._run('vectors', 'readonly', (store) => store.getAll())
            .then((list) => (Array.isArray(list) ? list : []))
            .catch(() => []);
    }

    vectorCount() {
        return this._run('vectors', 'readonly', (store) => store.count())
            .then((n) => (typeof n === 'number' ? n : 0))
            .catch(() => 0);
    }

    vectorClear() {
        return this._run('vectors', 'readwrite', (store) => store.clear())
            .then(() => true)
            .catch(() => false);
    }
}

window.kbMetaDB = new KBMetaDatabase();
