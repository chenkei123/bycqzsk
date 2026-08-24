/**
 * 一次性迁移：将 localStorage 中的大块图数据搬运到 IndexedDB
 * 幂等执行：迁移完成后设置 FLAG，下次启动自动跳过
 */
async function migrateLocalStorageToIndexedDB() {
    const FLAG = 'kb_storage_migrated_v4';
    if (localStorage.getItem(FLAG)) return; // 幂等
    try {
        await initVideoDB();
        // 1) 所有图数据键
        var graphKeys = ['relationsGraph', 'gg_master_graph', 'gg_growth_graph_data_v1'];
        for (var i = 0; i < localStorage.length; i++) {
            var k = localStorage.key(i);
            if (k && k.indexOf('gg_node_graph_') === 0) graphKeys.push(k);
        }
        for (var j = 0; j < graphKeys.length; j++) {
            var key = graphKeys[j];
            var raw = localStorage.getItem(key);
            if (!raw) continue;
            try {
                await videoDB.saveGraphData(key, JSON.parse(raw)); // 写成功才删旧副本
                localStorage.removeItem(key);
            } catch (e) {
                console.warn('[迁移] 图数据迁移失败，保留旧值:', key, e);
            }
        }
        // 2) kb_data_backup：videos 为空则恢复，最后删冗余副本
        var rawBackup = localStorage.getItem('kb_data_backup');
        if (rawBackup) {
            var all = await videoDB.getAllVideos();
            if (all.length === 0) {
                try {
                    var p = JSON.parse(rawBackup);
                    if (p.items && p.items.length) await videoDB.bulkImport(p.items);
                } catch (e) { console.warn('[迁移] 备份恢复失败:', e); }
            }
            localStorage.removeItem('kb_data_backup');
        }
        localStorage.setItem(FLAG, '1');
        console.log('[迁移] localStorage → IndexedDB 完成');
    } catch (e) {
        console.error('[迁移] 失败，下次启动重试:', e);
    }
}

class CoreService {
    constructor() {
        this.currentMode = MODE.TIMELINE;
        this.currentQuery = '';
        this.currentTagFilter = null;
        this.isLoading = false;
        this.searchIndex = null;
        this.searchCallbacks = new Map();
        this.searchRequestId = 0;
        this.eventListeners = new Map();
        this._videoCache = [];
        this._cacheVersion = 0;

        this.initSearch();
        this.initEventHandlers();
    }

    addEventListener(event, callback) {
        if (!this.eventListeners.has(event)) {
            this.eventListeners.set(event, []);
        }
        this.eventListeners.get(event).push(callback);
    }

    triggerEvent(event, data) {
        if (this.eventListeners.has(event)) {
            this.eventListeners.get(event).forEach(callback => {
                try {
                    callback(data);
                } catch (error) {
                    console.error('事件处理失败:', error);
                }
            });
        }
    }

    initSearch() {
        this.initMainThreadSearch();
    }

    initMainThreadSearch() {
        try {
            if (typeof FlexSearch === 'undefined') {
                console.warn('FlexSearch库未加载');
                this.searchIndex = null;
                return;
            }

            this.searchIndex = new FlexSearch.Document({
                tokenize: "full",
                resolution: 5,
                depth: 2,
                threshold: 1,
                encode: "advanced",
                document: {
                    id: "id",
                    index: [
                        { field: "title", tokenize: "full", resolution: 5, context: true, boost: 2 },
                        { field: "desc", tokenize: "full", resolution: 5, context: true, boost: 1 },
                        { field: "tags", tokenize: "full", resolution: 5, context: true, boost: 1.5 }
                    ]
                }
            });
        } catch (error) {
            console.warn('FlexSearch初始化失败，使用简单搜索:', error);
            this.searchIndex = null;
        }
    }

    initEventHandlers() {
        this.debouncedSearch = this.debounce(this.performSearch.bind(this), 300);
    }

    debounce(func, wait) {
        let timeout;
        return function executedFunction(...args) {
            const later = () => {
                clearTimeout(timeout);
                func(...args);
            };
            clearTimeout(timeout);
            timeout = setTimeout(later, wait);
        };
    }

    async refreshVideoCache() {
        try {
            this._videoCache = await videoDB.getAllVideos();
            this._cacheVersion++;
        } catch (e) {
            console.warn('刷新视频缓存失败:', e);
        }
    }

    async updateSearchIndex(videos = null) {
        if (!videos) {
            await this.refreshVideoCache();
            videos = this._videoCache;
        }

        if (this.searchIndex) {
            try {
                this.searchIndex.clear();
                videos.forEach(video => {
                    this.searchIndex.add({
                        id: video.id,
                        title: video.title || '',
                        desc: video.desc || '',
                        tags: Array.isArray(video.tags) ? video.tags.join(' ') : (video.tags || '')
                    });
                });
            } catch (error) {
                console.warn('更新搜索索引失败:', error);
            }
        }
    }

    async performSearch(query, callback) {
        this.currentQuery = query;

        if (!query.trim()) {
            const allVideos = this._videoCache.length > 0 ? this._videoCache : await videoDB.getAllVideos();
            callback(allVideos);
            return;
        }

        // 先用 FlexSearch 搜索（支持多字段 Document）
        if (this.searchIndex) {
            try {
                var rawResults = this.searchIndex.search(query, { limit: 200, threshold: 1 });
                var idSet = new Set();
                // Document.search 返回 [{ field, result: [{ id, score }] }]
                rawResults.forEach(function(fieldResult) {
                    (fieldResult.result || []).forEach(function(item) {
                        idSet.add(item.id);
                    });
                });

                var cache = this._videoCache.length > 0 ? this._videoCache : await videoDB.getAllVideos();
                var matched = cache.filter(function(v) { return idSet.has(v.id); });

                // 若 FlexSearch 有结果直接返回
                if (matched.length > 0) {
                    callback(matched);
                    return;
                }
            } catch (e) {
                console.warn('FlexSearch 搜索失败，降级到简单搜索:', e);
            }
        }

        // 降级：简单包含搜索
        try {
            var videos = await videoDB.searchVideos(query);
            callback(videos);
        } catch (e) {
            console.error('搜索失败:', e);
            callback([]);
        }
    }

    handleSearchResults(results, requestId) {
        const callback = this.searchCallbacks.get(requestId);
        if (callback) {
            callback(results);
            this.searchCallbacks.delete(requestId);
        }
    }

    handleSearchError(error, requestId) {
        const callback = this.searchCallbacks.get(requestId);
        if (callback) {
            console.error('搜索失败:', error);
            callback([]);
            this.searchCallbacks.delete(requestId);
        }
    }

    async getVideosByIds(ids) {
        if (ids.length === 0) return [];
        const cache = this._videoCache.length > 0 ? this._videoCache : await videoDB.getAllVideos();
        const idSet = new Set(ids);
        return cache.filter(video => idSet.has(video.id));
    }

    async switchMode(mode) {
        this.currentMode = mode;
        this.currentTagFilter = null;
        localStorage.setItem('currentMode', mode);
        this.triggerEvent('modeChanged', { mode });
    }

    setTagFilter(tag) {
        this.currentTagFilter = tag;
        this.triggerEvent('tagFilterChanged', { tag });
    }

    clearTagFilter() {
        this.currentTagFilter = null;
        this.triggerEvent('tagFilterChanged', { tag: null });
    }

    async addVideo(videoData) {
        try {
            // 去重检查：相同 URL 不再添加
            var cache = this._videoCache.length > 0 ? this._videoCache : await videoDB.getAllVideos();
            var exists = cache.some(function(item) {
                return item.url && videoData.url && item.url.replace(/\/+$/, '') === videoData.url.replace(/\/+$/, '');
            });
            if (exists) {
                throw new Error('该链接已存在，跳过添加');
            }

            const video = await videoDB.addVideo(videoData);
            await this.updateSearchIndex();
            this.triggerEvent('videoAdded', { video });
            return video;
        } catch (error) {
            console.error('添加视频失败:', error);
            throw error;
        }
    }

    async updateVideo(videoId, updates) {
        try {
            const video = await videoDB.updateVideo(videoId, updates);
            await this.updateSearchIndex();
            this.triggerEvent('videoUpdated', { video });
            return video;
        } catch (error) {
            console.error('更新视频失败:', error);
            throw error;
        }
    }

    async deleteVideo(videoId) {
        try {
            await videoDB.deleteVideo(videoId);
            await this.updateSearchIndex();
            this.triggerEvent('videoDeleted', { videoId });
        } catch (error) {
            console.error('删除视频失败:', error);
            throw error;
        }
    }

    async getTagStats(field = 'tags') {
        return await videoDB.getAllTagsWithStats(field);
    }

    async isUrlExists(url) {
        if (!url) return false;
        var normalized = url.replace(/\/+$/, '');
        var cache = this._videoCache.length > 0 ? this._videoCache : await videoDB.getAllVideos();
        return cache.some(function(item) {
            return item.url && item.url.replace(/\/+$/, '') === normalized;
        });
    }

    dispatchCustomEvent(eventName, data) {
        const event = new CustomEvent(eventName, { detail: data });
        document.dispatchEvent(event);
    }

    async initialize() {
        try {
            await videoDB.init();
            await migrateLocalStorageToIndexedDB();   // 先搬旧数据
            await this.refreshVideoCache();
            await this.updateSearchIndex();

            const savedMode = localStorage.getItem('currentMode');
            if (savedMode && Object.values(MODE).includes(savedMode)) {
                this.currentMode = savedMode;
            }

            // 防水：HTTPS 下申请持久化，被拒不影响功能
            try {
                if (navigator.storage && navigator.storage.persist) {
                    await navigator.storage.persist();
                }
            } catch (e) {}

            console.log('CoreService 初始化完成');
        } catch (error) {
            console.error('CoreService 初始化失败:', error);
            throw error;
        }
    }
}

let coreService = null;

function initCoreService() {
    if (!coreService) {
        coreService = new CoreService();
    }
    return coreService;
}

if (typeof module !== 'undefined' && module.exports) {
    module.exports = { CoreService, coreService, initCoreService, migrateLocalStorageToIndexedDB };
}
