// IO层 - IndexedDB 封装和存储操作

class VideoDatabase {
    constructor() {
        this.dbName = 'VideoKnowledgeDB';
        this.version = 4;
        this.db = null;
        this.isInitialized = false;
        this._initPromise = null;
    }

    /**
     * 初始化数据库
     */
    async init() {
        // 幂等：已在初始化中或已完成则直接返回
        if (this._initPromise) return this._initPromise;
        if (this.db && this.isInitialized) return this.db;

        this._initPromise = new Promise((resolve, reject) => {
            const request = indexedDB.open(this.dbName, this.version);

            request.onerror = () => {
                this._initPromise = null;
                console.error('IndexedDB 初始化失败:', request.error);
                reject(request.error);
            };

            request.onblocked = () => {
                this._initPromise = null;
                const msg = 'IndexedDB 升级被旧版本连接阻塞，请关闭所有打开本站的标签页/窗口后刷新。';
                console.error(msg);
                if (typeof alert === 'function') alert(msg);
                reject(new Error(msg));
            };

            request.onsuccess = () => {
                this.db = request.result;
                this.isInitialized = true;

                // 当数据库在其他标签页被升级时，主动关闭本连接避免阻塞升级
                this.db.onversionchange = () => {
                    console.warn('IndexedDB 版本在其他标签页变更，关闭当前连接');
                    this.db.close();
                    this.db = null;
                    this.isInitialized = false;
                    this._initPromise = null;
                };

                console.log('IndexedDB 初始化成功');
                resolve(this.db);
            };

            request.onupgradeneeded = (event) => {
                const db = event.target.result;

                if (!db.objectStoreNames.contains('videos')) {
                    // 首次创建：创建对象存储和索引
                    const store = db.createObjectStore('videos', {
                        keyPath: 'id',
                        autoIncrement: false
                    });

                    store.createIndex('title', 'title', { unique: false });
                    store.createIndex('tags', 'tags', { multiEntry: true });
                    store.createIndex('userTags', 'userTags', { multiEntry: true });
                    store.createIndex('addDate', 'addDate', { unique: false });
                    store.createIndex('updateDate', 'updateDate', { unique: false });

                    console.log('数据库结构创建完成');
                } else {
                    // 升级时保留已有数据，仅补充缺失的索引
                    const store = event.target.transaction.objectStore('videos');
                    if (!store.indexNames.contains('title')) {
                        store.createIndex('title', 'title', { unique: false });
                    }
                    if (!store.indexNames.contains('tags')) {
                        store.createIndex('tags', 'tags', { multiEntry: true });
                    }
                    if (!store.indexNames.contains('userTags')) {
                        store.createIndex('userTags', 'userTags', { multiEntry: true });
                    }
                    if (!store.indexNames.contains('addDate')) {
                        store.createIndex('addDate', 'addDate', { unique: false });
                    }
                    if (!store.indexNames.contains('updateDate')) {
                        store.createIndex('updateDate', 'updateDate', { unique: false });
                    }

                    console.log('数据库结构升级完成（数据已保留）');
                }

                // 版本2：新增 likes 存储（点赞数据）
                if (!db.objectStoreNames.contains('likes')) {
                    db.createObjectStore('likes', { keyPath: 'id' });
                    console.log('likes 存储创建完成');
                }

                // 版本4：图数据从 localStorage 迁出
                if (!db.objectStoreNames.contains('__kb_graph__')) {
                    db.createObjectStore('__kb_graph__', { keyPath: 'key' });
                    console.log('__kb_graph__ 存储创建完成');
                }
            };
        });

        return this._initPromise;
    }

    /**
     * 获取数据库连接
     */
    async getDB() {
        if (!this.isInitialized) {
            await this.init();
        }
        return this.db;
    }

    /**
     * 添加视频
     */
    async addVideo(videoData) {
        const db = await this.getDB();
        return new Promise((resolve, reject) => {
            const transaction = db.transaction(['videos'], 'readwrite');
            const store = transaction.objectStore('videos');
            
            const content = videoData.type === 'article' ? new ArticleInfo(videoData) : new VideoInfo(videoData);
            const request = store.add(content.toObject());

            request.onsuccess = () => {
                console.log('内容添加成功:', content.id);
                resolve(content);
            };

            request.onerror = () => {
                console.error('内容添加失败:', request.error);
                reject(request.error);
            };
        });
    }

    /**
     * 更新视频
     */
    async updateVideo(videoId, updates) {
        const db = await this.getDB();
        return new Promise((resolve, reject) => {
            const transaction = db.transaction(['videos'], 'readwrite');
            const store = transaction.objectStore('videos');

            // 先获取现有数据
            const getRequest = store.get(videoId);
            
            getRequest.onsuccess = () => {
                const existingVideo = getRequest.result;
                if (!existingVideo) {
                    reject(new Error('视频不存在'));
                    return;
                }

                // 合并更新
                const updatedContent = {
                    ...existingVideo,
                    ...updates,
                    updateDate: Date.now()
                };

                const putRequest = store.put(updatedContent);
                
                putRequest.onsuccess = () => {
                    console.log('内容更新成功:', videoId);
                    resolve(ContentInfo.fromObject(updatedContent));
                };

                putRequest.onerror = () => {
                    reject(putRequest.error);
                };
            };

            getRequest.onerror = () => {
                reject(getRequest.error);
            };
        });
    }

    /**
     * 删除视频
     */
    async deleteVideo(videoId) {
        const db = await this.getDB();
        return new Promise((resolve, reject) => {
            const transaction = db.transaction(['videos'], 'readwrite');
            const store = transaction.objectStore('videos');
            const request = store.delete(videoId);

            request.onsuccess = () => {
                console.log('视频删除成功:', videoId);
                resolve(videoId);
            };

            request.onerror = () => {
                console.error('视频删除失败:', request.error);
                reject(request.error);
            };
        });
    }

    /**
     * 获取所有视频
     */
    async getAllVideos() {
        const db = await this.getDB();
        return new Promise((resolve, reject) => {
            const transaction = db.transaction(['videos'], 'readonly');
            const store = transaction.objectStore('videos');
            const request = store.getAll();

            request.onsuccess = () => {
                // 过滤掉系统记录（如 __kb_relations_edges__），避免显示为空白节点/链接
                const contents = request.result
                    .filter(item => !item._isSystem)
                    .map(item => ContentInfo.fromObject(item));
                resolve(contents);
            };

            request.onerror = () => {
                reject(request.error);
            };
        });
    }

    /**
     * 按时间倒序查询视频（用于时间线模式）
     */
    async queryVideosByDate(offset = 0, limit = PAGINATION_CONFIG.timeline.pageSize) {
        const db = await this.getDB();
        return new Promise((resolve, reject) => {
            const transaction = db.transaction(['videos'], 'readonly');
            const store = transaction.objectStore('videos');
            const index = store.index('addDate');
            
            const videos = [];
            let count = 0;
            let hasSkipped = false;

            // 使用游标倒序遍历（从最新到最旧）
            const request = index.openCursor(null, 'prev');

            request.onsuccess = (event) => {
                const cursor = event.target.result;
                
                if (!cursor) {
                    resolve(videos);
                    return;
                }

                // 跳过指定数量的记录
                if (!hasSkipped && offset > 0) {
                    cursor.advance(offset);
                    hasSkipped = true;
                    return;
                }

                // 收集数据直到达到限制
                if (count < limit) {
                    videos.push(VideoInfo.fromObject(cursor.value));
                    count++;
                    cursor.continue();
                } else {
                    resolve(videos);
                }
            };

            request.onerror = () => {
                reject(request.error);
            };
        });
    }

    /**
     * 按标签查询视频（支持 tags / userTags 字段）
     */
    async queryVideosByTag(tag, offset = 0, limit = 50, field = 'tags') {
        const db = await this.getDB();
        return new Promise((resolve, reject) => {
            const transaction = db.transaction(['videos'], 'readonly');
            const store = transaction.objectStore('videos');
            // 优先使用对应字段的索引；若不存在则全表遍历
            const indexName = field === 'userTags' ? 'userTags' : 'tags';
            const hasIndex = store.indexNames.contains(indexName);
            const index = hasIndex ? store.index(indexName) : null;

            const videos = [];
            let count = 0;
            let hasSkipped = false;

            // 如果没有对应索引，降级为全表遍历
            if (!index) {
                const allRequest = store.openCursor();
                allRequest.onsuccess = (event) => {
                    const cursor = event.target.result;
                    if (!cursor) {
                        resolve(videos);
                        return;
                    }
                    const item = cursor.value;
                    const arr = Array.isArray(item[field]) ? item[field] : [];
                    if (arr.includes(tag)) {
                        if (!hasSkipped && offset > 0) {
                            hasSkipped = true;
                            cursor.continue();
                            return;
                        }
                        if (count < limit) {
                            videos.push(VideoInfo.fromObject(item));
                            count++;
                        } else {
                            resolve(videos);
                            return;
                        }
                    }
                    cursor.continue();
                };
                allRequest.onerror = () => reject(allRequest.error);
                return;
            }

            const request = index.openCursor(IDBKeyRange.only(tag));

            request.onsuccess = (event) => {
                const cursor = event.target.result;
                
                if (!cursor) {
                    resolve(videos);
                    return;
                }

                // 跳过指定数量的记录
                if (!hasSkipped && offset > 0) {
                    cursor.advance(offset);
                    hasSkipped = true;
                    return;
                }

                // 收集数据直到达到限制
                if (count < limit) {
                    videos.push(VideoInfo.fromObject(cursor.value));
                    count++;
                    cursor.continue();
                } else {
                    resolve(videos);
                }
            };

            request.onerror = () => {
                reject(request.error);
            };
        });
    }

    /**
     * 搜索视频（基础文本搜索，高性能搜索在worker中实现）
     */
    async searchVideos(query, limit = 50) {
        if (!query.trim()) {
            return this.getAllVideos();
        }

        const allVideos = await this.getAllVideos();
        const searchTerm = query.toLowerCase();
        
        return allVideos.filter(video => {
            return video.title.toLowerCase().includes(searchTerm) ||
                   video.desc.toLowerCase().includes(searchTerm) ||
                   video.tags.some(tag => tag.toLowerCase().includes(searchTerm));
        }).slice(0, limit);
    }

    /**
     * 获取所有标签及其统计
     */
    async getAllTagsWithStats(field = 'tags') {
        const allVideos = await this.getAllVideos();
        const tagStats = {};

        allVideos.forEach(video => {
            const tags = Array.isArray(video[field]) ? video[field] : [];
            tags.forEach(tag => {
                if (!tagStats[tag]) {
                    tagStats[tag] = { count: 0, videos: [] };
                }
                tagStats[tag].count++;
                tagStats[tag].videos.push(video.id);
            });
        });

        return tagStats;
    }

    /**
     * 保存点赞记录到 IndexedDB
     */
    async putLike(like) {
        const db = await this.getDB();
        return new Promise((resolve, reject) => {
            const transaction = db.transaction(['likes'], 'readwrite');
            const store = transaction.objectStore('likes');
            const request = store.put(like);
            request.onsuccess = () => {
                resolve(like);
            };
            request.onerror = () => {
                console.error('保存点赞记录失败:', request.error);
                reject(request.error);
            };
        });
    }

    /**
     * 获取单条点赞记录
     */
    async getLike(id) {
        const db = await this.getDB();
        return new Promise((resolve, reject) => {
            const transaction = db.transaction(['likes'], 'readonly');
            const store = transaction.objectStore('likes');
            const request = store.get(id);
            request.onsuccess = () => {
                resolve(request.result || null);
            };
            request.onerror = () => {
                reject(request.error);
            };
        });
    }

    /**
     * 批量获取点赞记录
     */
    async getLikes(idArray) {
        const db = await this.getDB();
        return new Promise((resolve, reject) => {
            const transaction = db.transaction(['likes'], 'readonly');
            const store = transaction.objectStore('likes');
            const results = {};
            let remaining = idArray.length;
            if (remaining === 0) { resolve(results); return; }
            idArray.forEach(id => {
                const request = store.get(id);
                request.onsuccess = () => {
                    if (request.result) results[id] = request.result;
                    remaining--;
                    if (remaining === 0) resolve(results);
                };
                request.onerror = () => {
                    remaining--;
                    if (remaining === 0) resolve(results);
                };
            });
        });
    }

    /**
     * 按标签分组获取视频（用于知识图谱模式）
     */
    async queryVideosGroupedByTags() {
        const tagStats = await this.getAllTagsWithStats();
        const groupedVideos = {};

        for (const [tag, stats] of Object.entries(tagStats)) {
            // 获取该标签下的所有视频
            const videos = await this.queryVideosByTag(tag, 0, 100);
            groupedVideos[tag] = {
                tag,
                count: stats.count,
                videos: videos
            };
        }

        return groupedVideos;
    }

    /**
     * 获取视频数量统计
     */
    async getVideoStats() {
        const allVideos = await this.getAllVideos();
        const tagStats = await this.getAllTagsWithStats();
        
        return {
            totalVideos: allVideos.length,
            totalTags: Object.keys(tagStats).length,
            latestVideo: allVideos.length > 0 ? 
                allVideos.reduce((latest, video) => 
                    video.addDate > latest.addDate ? video : latest
                ) : null
        };
    }

    /**
     * 导出所有数据为JSON
     */
    async exportData() {
        const allVideos = await this.getAllVideos();
        return {
            version: this.version,
            exportDate: new Date().toISOString(),
            videos: allVideos.map(video => video.toObject())
        };
    }

    /**
     * 从JSON导入数据
     */
    async importData(data) {
        if (!data.videos || !Array.isArray(data.videos)) {
            throw new Error('无效的数据格式');
        }

        const db = await this.getDB();
        const transaction = db.transaction(['videos'], 'readwrite');
        const store = transaction.objectStore('videos');

        // 清空现有数据
        await new Promise((resolve, reject) => {
            const clearRequest = store.clear();
            clearRequest.onsuccess = () => resolve();
            clearRequest.onerror = () => reject(clearRequest.error);
        });

        // 导入新数据
        const importPromises = data.videos.map(videoData => {
            return new Promise((resolve, reject) => {
                const video = new VideoInfo(videoData);
                const request = store.add(video.toObject());
                
                request.onsuccess = () => resolve();
                request.onerror = () => reject(request.error);
            });
        });

        await Promise.all(importPromises);
        console.log(`成功导入 ${importPromises.length} 个视频`);
    }

    /**
     * 批量导入数据（使用 put，不清空已有数据，适合备份恢复）
     */
    async bulkImport(items) {
        if (!items || !Array.isArray(items)) {
            return 0;
        }

        const db = await this.getDB();
        let successCount = 0;

        for (const item of items) {
            try {
                await new Promise((resolve) => {
                    const transaction = db.transaction(['videos'], 'readwrite');
                    const store = transaction.objectStore('videos');
                    const content = item.type === 'article'
                        ? new ArticleInfo(item)
                        : new VideoInfo(item);
                    const request = store.put(content.toObject());

                    request.onsuccess = () => {
                        successCount++;
                        resolve();
                    };
                    request.onerror = () => resolve();
                });
            } catch (e) {
                // 忽略单条错误
            }
        }

        console.log(`批量导入完成，共 ${successCount} 条`);
        return successCount;
    }

    /**
     * 清除所有数据
     */
    async clearAllData() {
        const db = await this.getDB();
        return new Promise((resolve, reject) => {
            const transaction = db.transaction(['videos'], 'readwrite');
            const store = transaction.objectStore('videos');
            const request = store.clear();

            request.onsuccess = () => {
                console.log('所有数据已清除');
                resolve();
            };

            request.onerror = () => {
                reject(request.error);
            };
        });
    }

    /**
     * 保存关系图谱的边数据（手动添加的关系）到 IndexedDB
     */
    async saveRelationsEdges(edges) {
        const db = await this.getDB();
        return new Promise((resolve, reject) => {
            const transaction = db.transaction(['videos'], 'readwrite');
            const store = transaction.objectStore('videos');

            // 使用固定的 id 存储关系数据
            const data = {
                id: '__kb_relations_edges__',
                _isSystem: true,
                edges: edges || [],
                savedAt: Date.now()
            };

            const request = store.put(data);
            request.onsuccess = () => {
                console.log('关系数据保存到 IndexedDB 成功');
                resolve();
            };
            request.onerror = () => {
                console.error('关系数据保存到 IndexedDB 失败:', request.error);
                reject(request.error);
            };
        });
    }

    /**
     * 从 IndexedDB 加载关系图谱的边数据
     */
    async loadRelationsEdges() {
        const db = await this.getDB();
        return new Promise((resolve, reject) => {
            const transaction = db.transaction(['videos'], 'readonly');
            const store = transaction.objectStore('videos');
            const request = store.get('__kb_relations_edges__');

            request.onsuccess = () => {
                const result = request.result;
                if (result && result.edges) {
                    resolve(result.edges);
                } else {
                    resolve([]);
                }
            };
            request.onerror = () => {
                console.error('从 IndexedDB 加载关系数据失败:', request.error);
                reject(request.error);
            };
        });
    }

    // ===== 云同步支持（sync.js 使用） =====

    /**
     * 获取 videos 存储中的全部原始记录（含系统记录）
     */
    async getAllRawVideos() {
        const db = await this.getDB();
        return new Promise((resolve, reject) => {
            const transaction = db.transaction(['videos'], 'readonly');
            const request = transaction.objectStore('videos').getAll();
            request.onsuccess = () => resolve(request.result || []);
            request.onerror = () => reject(request.error);
        });
    }

    /**
     * 用给定列表整体替换 videos 存储内容（点赞数据在 likes 存储，不受影响）
     */
    async replaceAllContent(items) {
        const db = await this.getDB();
        return new Promise((resolve, reject) => {
            const transaction = db.transaction(['videos'], 'readwrite');
            const store = transaction.objectStore('videos');
            const clearRequest = store.clear();
            clearRequest.onerror = () => reject(clearRequest.error);
            clearRequest.onsuccess = () => {
                let count = 0;
                (items || []).forEach(item => {
                    store.put(item);
                    count++;
                });
                transaction.oncomplete = () => resolve(count);
                transaction.onerror = () => reject(transaction.error);
            };
        });
    }

    /**
     * 导出全部图谱数据（key → data）
     */
    async listAllGraphData() {
        const db = await this.getDB();
        return new Promise((resolve, reject) => {
            const transaction = db.transaction(['__kb_graph__'], 'readonly');
            const request = transaction.objectStore('__kb_graph__').getAll();
            request.onsuccess = () => {
                const out = {};
                (request.result || []).forEach(row => {
                    if (row && row.key) out[row.key] = row.data;
                });
                resolve(out);
            };
            request.onerror = () => reject(request.error);
        });
    }

    /**
     * 用给定对象整体替换图谱数据
     */
    async replaceAllGraphData(obj) {
        const db = await this.getDB();
        return new Promise((resolve, reject) => {
            const transaction = db.transaction(['__kb_graph__'], 'readwrite');
            const store = transaction.objectStore('__kb_graph__');
            const clearRequest = store.clear();
            clearRequest.onerror = () => reject(clearRequest.error);
            clearRequest.onsuccess = () => {
                const keys = Object.keys(obj || {});
                keys.forEach(k => {
                    store.put({ key: k, data: obj[k], savedAt: Date.now() });
                });
                transaction.oncomplete = () => resolve(keys.length);
                transaction.onerror = () => reject(transaction.error);
            };
        });
    }

    // ===== 版本4：图数据读写（从 localStorage 迁移至此） =====

    async saveGraphData(key, data) {
        const db = await this.getDB();
        return new Promise((resolve, reject) => {
            const t = db.transaction(['__kb_graph__'], 'readwrite');
            const req = t.objectStore('__kb_graph__').put({ key: key, data: data, savedAt: Date.now() });
            req.onsuccess = () => resolve();
            req.onerror = () => reject(req.error);
        });
    }

    async loadGraphData(key) {
        const db = await this.getDB();
        return new Promise((resolve, reject) => {
            const t = db.transaction(['__kb_graph__'], 'readonly');
            const req = t.objectStore('__kb_graph__').get(key);
            req.onsuccess = () => resolve(req.result ? req.result.data : null);
            req.onerror = () => reject(req.error);
        });
    }

    async removeGraphData(key) {
        const db = await this.getDB();
        return new Promise((resolve, reject) => {
            const t = db.transaction(['__kb_graph__'], 'readwrite');
            const req = t.objectStore('__kb_graph__').delete(key);
            req.onsuccess = () => resolve();
            req.onerror = () => reject(req.error);
        });
    }

    async clearAllGraphData() {
        const db = await this.getDB();
        return new Promise((resolve, reject) => {
            const t = db.transaction(['__kb_graph__'], 'readwrite');
            const req = t.objectStore('__kb_graph__').clear();
            req.onsuccess = () => resolve();
            req.onerror = () => reject(req.error);
        });
    }
}

let videoDB = null;

/**
 * 初始化 videoDB（创建实例 + 连接 IndexedDB）
 * 返回 Promise<VideoDatabase>，确保数据库连接就绪
 */
function initVideoDB() {
    if (!videoDB) {
        videoDB = new VideoDatabase();
    }
    return videoDB.init().then(function () {
        return videoDB;
    });
}

// 导出
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { VideoDatabase, videoDB, initVideoDB };
}