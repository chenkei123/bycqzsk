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
                minlength: 2,
                // 注意：不要配置 encode 字符串——FlexSearch 0.7.31 bundle 的字符串编码器查表损坏
                //（任何 encode 名都会在 add 时抛 "this.encode is not a function"），使用默认编码即可
                // minlength:2 与归一化清洗（_sanitizeIndexText）双保险：单字符 token（如「3.5」
                // 剥离标点后的「5」）会触发 bundle 内部空编码崩溃（this.C is not a function）
                document: {
                    id: "id",
                    index: [
                        { field: "title", tokenize: "full", resolution: 5, context: true, boost: 2 },
                        { field: "desc", tokenize: "full", resolution: 5, context: true, boost: 1 },
                        { field: "tags", tokenize: "full", resolution: 5, context: true, boost: 1.5 },
                        { field: "pinyin", tokenize: "full", resolution: 4, context: true, boost: 1 }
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

    /**
     * 取全量内容（优先内存缓存，避免渲染路径重复全量读 IndexedDB）。
     * 缓存一致性由 videoAdded/Updated/Deleted 事件与云同步刷新保证。
     */
    async getVideosCached() {
        if (!this._videoCache || this._videoCache.length === 0) {
            await this.refreshVideoCache();
        }
        return this._videoCache;
    }

    async updateSearchIndex(videos = null) {
        if (!videos) {
            await this.refreshVideoCache();
            videos = this._videoCache;
        }

        if (this.searchIndex) {
            try {
                // 增量更新：与上次索引的指纹比对，仅处理新增/变更/删除的条目；
                // 首次构建或变化过大时退回全量重建（保证一致性）
                var fp = {};
                var docs = [];
                for (var i = 0; i < videos.length; i++) {
                    var v = videos[i];
                    if (!v || !v.id || v._isSystem) continue;
                    fp[v.id] = this._docFingerprint(v);
                    docs.push({
                        id: v.id,
                        title: this._sanitizeIndexText(v.title || ''),
                        desc: this._sanitizeIndexText(v.desc || ''),
                        tags: this._sanitizeIndexText(Array.isArray(v.tags) ? v.tags.join(' ') : (v.tags || '')),
                        pinyin: this._sanitizeIndexText(this._buildPinyinField(v.title || ''))
                    });
                }

                var prev = this._indexFp;
                if (!prev) {
                    // 首次构建：新实例本为空，直接逐条添加
                    //（注意：FlexSearch 0.7 的 Document 索引没有 clear() 方法，
                    //  旧代码在这里调用 clear 会抛错并中断整个索引构建——历史 bug，已修复）
                    for (var d = 0; d < docs.length; d++) this.searchIndex.add(docs[d]);
                } else {
                    var changed = 0;
                    // 删除已不存在的
                    for (var oldId in prev) {
                        if (!Object.prototype.hasOwnProperty.call(prev, oldId)) continue;
                        if (!fp[oldId]) {
                            try { this.searchIndex.remove(oldId); } catch (e) { /* 忽略 */ }
                            changed++;
                        }
                    }
                    // 新增或变更的（变更 = 先移除再添加）
                    for (var dd = 0; dd < docs.length; dd++) {
                        var doc = docs[dd];
                        if (prev[doc.id] === fp[doc.id]) continue;
                        try { this.searchIndex.remove(doc.id); } catch (e) { /* 新文档无需移除 */ }
                        this.searchIndex.add(doc);
                        changed++;
                    }
                    // 变化比例过大（>40% 或超过 300 条）时全量重建：
                    // Document 索引无 clear，按上次指纹逐条移除后重新添加
                    var total = Math.max(Object.keys(fp).length, Object.keys(prev).length, 1);
                    if (changed > 300 || changed / total > 0.4) {
                        for (var oldId2 in prev) {
                            if (!Object.prototype.hasOwnProperty.call(prev, oldId2)) continue;
                            try { this.searchIndex.remove(oldId2); } catch (e) { /* 忽略 */ }
                        }
                        for (var da = 0; da < docs.length; da++) this.searchIndex.add(docs[da]);
                        console.log('[搜索索引] 变化较大（' + changed + ' 条），已全量重建');
                    }
                }
                this._indexFp = fp;
            } catch (error) {
                console.warn('更新搜索索引失败:', error);
            }
        }
    }

    /** 文档指纹：标题/描述/标签任一变化即视为需重建该条（拼音由标题决定，无需单列） */
    _docFingerprint(v) {
        return (v.title || '') + '\u0001' + (v.desc || '') + '\u0001' +
            (Array.isArray(v.tags) ? v.tags.join('|') : (v.tags || ''));
    }

    /**
     * 索引文本归一化：把所有非 [a-z0-9 中文] 字符折叠为空格。
     * 根因：FlexSearch 0.7.31 的 full 分词对含标点的混合 token（如「鸣潮3.5」「41-10」）
     * 会在标点剥离后产生空编码，add 时直接抛 "this.C is not a function"——
     * 这是该版本的内部缺陷，任何"按空白过滤"都防不住，必须在入索引前归一化。
     */
    _sanitizeIndexText(s) {
        return String(s || '').toLowerCase()
            .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
            .trim();
    }

    /**
     * 空闲构建索引：首屏渲染不等待索引；构建完成前搜索走简单包含搜索兜底
     */
    _scheduleIndexBuild() {
        if (this._indexBuildScheduled) return;
        this._indexBuildScheduled = true;
        var self = this;
        var run = function () {
            self._indexBuildScheduled = false;
            self.updateSearchIndex();
        };
        if (typeof requestIdleCallback === 'function') {
            requestIdleCallback(run, { timeout: 3000 });
        } else {
            setTimeout(run, 1200);
        }
    }

    /**
     * 生成拼音检索字段（连写全拼 + 首字母串），依赖 pinyin-pro（缺库时返回空串优雅降级）。
     * 连写形式配合 full 分词的子串索引：输入 'yinghe'、'yhzs' 等任意连续片段均可命中。
     * 例：「硬核战双」→ "yinghezhanshuang yhzs"
     */
    _buildPinyinField(title) {
        if (!title || typeof pinyinPro === 'undefined' || !pinyinPro) return '';
        try {
            var full = pinyinPro.pinyin(title, { toneType: 'none', type: 'array' }).join('');
            var initials = pinyinPro.pinyin(title, { pattern: 'first', toneType: 'none', type: 'array' }).join('');
            return (full + ' ' + initials).trim();
        } catch (e) {
            return '';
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
                var rawResults = this.searchIndex.search(query, { limit: 200 });
                var idSet = new Set();
                // Document.search 0.7.x 返回 [{ field, result: ['<id>', ...] }]（元素为字符串 id，
                // 0.8 起才是 { id, score } 对象）。旧代码按 item.id 提取得到 undefined，
                // 导致 FlexSearch 结果被整体丢弃、搜索永远走简单兜底——拼音搜索因此从未生效。
                rawResults.forEach(function(fieldResult) {
                    (fieldResult.result || []).forEach(function(item) {
                        idSet.add(typeof item === 'string' ? item : item.id);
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
            this._scheduleIndexBuild();   // 索引空闲构建：首屏渲染不等待（搜索有简单兜底）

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
