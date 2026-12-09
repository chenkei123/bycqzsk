/**
 * 云同步模块（sync.js）
 *
 * 目标：让管理员（开发者模式 + 配置 GitHub Token）发布的内容，在所有设备、所有浏览器上都能看到。
 *
 * 原理：
 *   1. 管理员点击「发布到线上」→ 把本地 IndexedDB 的内容（视频/文章、管理员关键词、关系图谱）
 *      打包成 data.json，通过 GitHub Contents API 提交到仓库（chenkei123/bycqzsk 的 main 分支）。
 *   2. 任何人打开网站（index / 生长线 / 关系图谱）→ 拉取仓库里的 data.json，
 *      若版本比本地新则用线上数据覆盖本地库，并提示「已同步 N 条内容」。
 *
 * 隐私与边界：
 *   - 游客本地的点赞、用户关键词（userTags）、搜索历史等个人数据不会被线上数据覆盖。
 *   - 只有配置了 Token 且处于开发者模式的浏览器才能写入线上；其他访客为只读。
 *   - Token 只保存在当前浏览器的 localStorage，不会写进代码，也不会上传。
 */

(function (global) {
    'use strict';

    var SCHEMA_VERSION = 1;

    var DEFAULTS = {
        repo: 'chenkei123/bycqzsk',
        branch: 'main',
        path: 'data.json'
    };

    var LS = {
        token: 'kbSyncToken',
        repo: 'kbSyncRepo',
        branch: 'kbSyncBranch',
        path: 'kbSyncPath',
        appliedAt: 'kbSyncAppliedUpdatedAt',
        remoteAt: 'kbSyncRemoteUpdatedAt',
        publishedAt: 'kbSyncPublishedAt',
        lastSource: 'kbSyncLastSource',
        fingerprint: 'kbSyncPublishedFingerprint',
        lastError: 'kbSyncLastError'
    };

    var PERSONAL_KEYS = ['userTags']; // 不同设备各自保留的字段

    function log() {
        try { console.log.apply(console, ['[云同步]'].concat(Array.prototype.slice.call(arguments))); } catch (e) {}
    }
    function warn() {
        try { console.warn.apply(console, ['[云同步]'].concat(Array.prototype.slice.call(arguments))); } catch (e) {}
    }

    function lsGet(key, fallback) {
        try {
            var v = localStorage.getItem(key);
            return v === null || v === undefined ? fallback : v;
        } catch (e) { return fallback; }
    }
    function lsSet(key, value) {
        try { localStorage.setItem(key, String(value)); } catch (e) {}
    }

    function getConfig() {
        var repo = (lsGet(LS.repo, '') || DEFAULTS.repo).trim();
        var parts = repo.split('/');
        return {
            token: (lsGet(LS.token, '') || '').trim(),
            repo: repo,
            owner: parts[0] || '',
            name: parts[1] || '',
            branch: (lsGet(LS.branch, '') || DEFAULTS.branch).trim(),
            path: (lsGet(LS.path, '') || DEFAULTS.path).trim().replace(/^\/+/, '')
        };
    }

    function setConfig(patch) {
        if (patch.repo !== undefined) lsSet(LS.repo, patch.repo);
        if (patch.branch !== undefined) lsSet(LS.branch, patch.branch);
        if (patch.path !== undefined) lsSet(LS.path, patch.path);
        if (patch.token !== undefined) lsSet(LS.token, patch.token);
        return getConfig();
    }

    // ---------- 数据源 ----------

    function buildSources(cfg) {
        var t = Date.now();
        var list = [
            {
                id: 'gcore',
                label: 'gCore jsDelivr 镜像',
                url: 'https://gcore.jsdelivr.net/gh/' + cfg.repo + '@' + cfg.branch + '/' + cfg.path + '?t=' + t
            },
            {
                id: 'fastly',
                label: 'Fastly jsDelivr 镜像',
                url: 'https://fastly.jsdelivr.net/gh/' + cfg.repo + '@' + cfg.branch + '/' + cfg.path + '?t=' + t
            },
            {
                id: 'testingcf',
                label: 'CloudFlare jsDelivr 镜像',
                url: 'https://testingcf.jsdelivr.net/gh/' + cfg.repo + '@' + cfg.branch + '/' + cfg.path + '?t=' + t
            },
            {
                id: 'jsdelivr',
                label: 'jsDelivr CDN',
                url: 'https://cdn.jsdelivr.net/gh/' + cfg.repo + '@' + cfg.branch + '/' + cfg.path + '?t=' + t
            },
            {
                id: 'pages',
                label: 'GitHub Pages',
                url: 'https://' + cfg.owner + '.github.io/' + cfg.name + '/' + cfg.path + '?t=' + t
            },
            {
                id: 'raw',
                label: 'raw.githubusercontent',
                url: 'https://raw.githubusercontent.com/' + cfg.repo + '/' + cfg.branch + '/' + cfg.path + '?t=' + t
            }
        ];
        // 上一次成功的源优先，减少等待
        var last = lsGet(LS.lastSource, '');
        if (last) {
            for (var i = 0; i < list.length; i++) {
                if (list[i].id === last && i > 0) {
                    var hit = list.splice(i, 1)[0];
                    list.unshift(hit);
                    break;
                }
            }
        }
        return list;
    }

    function fetchWithTimeout(url, timeout, externalController) {
        return new Promise(function (resolve, reject) {
            var timer = null;
            var settled = false;
            var controller = externalController ||
                (typeof AbortController !== 'undefined' ? new AbortController() : null);

            function finish(fn, value) {
                if (settled) return;
                settled = true;
                if (timer) clearTimeout(timer);
                fn(value);
            }

            // 注意：定时器必须覆盖到 body 下载完成，不能一收到响应头就清除。
            // 否则大文件慢速下载时「超时」形同虚设（旧版 11MB data.json 卡死的主因之一）。
            if (controller) {
                timer = setTimeout(function () {
                    try { controller.abort(); } catch (e) {}
                    finish(reject, new Error('请求超时（' + Math.round(timeout / 1000) + 's，含下载）'));
                }, timeout);
            }

            var opts = { cache: 'no-store' };
            if (controller) opts.signal = controller.signal;

            fetch(url, opts).then(function (res) {
                if (!res.ok) {
                    finish(reject, new Error('HTTP ' + res.status));
                    return null;
                }
                return res.text();
            }).then(function (text) {
                if (text === null || text === undefined) return;
                finish(resolve, text);
            }).catch(function (err) {
                finish(reject, err);
            });
        });
    }

    function parsePayload(text) {
        var data = JSON.parse(text);
        if (!data || typeof data !== 'object') throw new Error('数据格式不正确');
        if (!Array.isArray(data.videos)) throw new Error('缺少 videos 字段');
        return data;
    }

    /**
     * 依次尝试各个数据源，返回 { payload, source }
     */
    async function fetchRemote(cfg, opts) {
        cfg = cfg || getConfig();
        opts = opts || {};
        var sources = buildSources(cfg);
        var errors = [];

        // 管理员（有 Token）优先走 API：实时、不受 CDN 缓存影响、不受限流外访问限制
        if (cfg.token) {
            try {
                var apiPayload = await fetchRemoteViaApi(cfg);
                if (apiPayload) return { payload: apiPayload, source: { id: 'api', label: 'GitHub API' } };
            } catch (e) {
                errors.push('api: ' + e.message);
            }
        }

        // 并行竞速：所有源同时发起，谁先成功用谁（实测部分源被网络阻断、部分源极慢，
        // 串行逐源尝试会让最坏情况变成超时时间 × 源数）
        // 注意：一旦某个源成功，必须 abort 其余请求，否则会白下好几份全量数据
        var controllers = [];
        var attempts = sources.map(function (src) {
            var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
            if (ctrl) controllers.push(ctrl);
            return fetchWithTimeout(src.url, opts.timeout || 45000, ctrl).then(function (text) {
                var payload = parsePayload(text);
                lsSet(LS.lastSource, src.id);
                log('拉取成功：' + src.label);
                return { payload: payload, source: src };
            }).catch(function (e) {
                var msg = src.id + ': ' + (e && e.message ? e.message : String(e));
                errors.push(msg);
                warn('源不可用：' + src.label + ' → ' + msg);
                throw e;
            });
        });
        try {
            var winner = await Promise.any(attempts);
            // 胜出后立即掐断其他仍在下载的请求，避免多份全量流量
            controllers.forEach(function (c) { try { c.abort(); } catch (e) {} });
            return winner;
        } catch (e) {
            var err = new Error('所有数据源均不可用（' + errors.join('；') + '）');
            err.errors = errors;
            throw err;
        }
    }

    /**
     * 轻量版本探针：只拉取 version.json（几百字节，随发布一同更新），
     * 用于在不下载全量 data.json 的情况下判断线上是否有更新。
     * 探针不可用（未发布过/被阻断）时返回 null，由调用方回退到全量拉取。
     */
    async function probeRemoteVersion(cfg, opts) {
        cfg = cfg || getConfig();
        opts = opts || {};
        var versionPath = String(cfg.path || 'data.json').replace(/[^/]+$/, 'version.json');
        if (versionPath === String(cfg.path)) return null;   // 无法推导同级路径时不使用探针
        var t = Date.now();
        var sources = [
            'https://gcore.jsdelivr.net/gh/' + cfg.repo + '@' + cfg.branch + '/' + versionPath + '?t=' + t,
            'https://fastly.jsdelivr.net/gh/' + cfg.repo + '@' + cfg.branch + '/' + versionPath + '?t=' + t,
            'https://testingcf.jsdelivr.net/gh/' + cfg.repo + '@' + cfg.branch + '/' + versionPath + '?t=' + t,
            'https://cdn.jsdelivr.net/gh/' + cfg.repo + '@' + cfg.branch + '/' + versionPath + '?t=' + t,
            'https://' + cfg.owner + '.github.io/' + cfg.name + '/' + versionPath + '?t=' + t
        ];
        var attempts = sources.map(function (url) {
            return fetchWithTimeout(url, opts.timeout || 8000).then(function (text) {
                var data = JSON.parse(text);
                if (!data || !Number(data.updatedAt)) throw new Error('探针内容无效');
                return { updatedAt: Number(data.updatedAt) };
            });
        });
        try {
            return await Promise.any(attempts);
        } catch (e) {
            return null;
        }
    }

    async function fetchRemoteViaApi(cfg) {
        var url = 'https://api.github.com/repos/' + cfg.repo + '/contents/' + cfg.path + '?ref=' + encodeURIComponent(cfg.branch) + '&t=' + Date.now();
        var res = await fetch(url, {
            headers: {
                'Authorization': 'Bearer ' + cfg.token,
                'Accept': 'application/vnd.github+json'
            },
            cache: 'no-store'
        });
        if (res.status === 404) return null;
        if (!res.ok) throw new Error('GitHub API HTTP ' + res.status);
        var meta = await res.json();
        if (!meta || !meta.content) return null;
        return parsePayload(decodeBase64Utf8(meta.content.replace(/\n/g, '')));
    }

    // ---------- 编码工具 ----------

    function encodeBase64Utf8(str) {
        var bytes = new TextEncoder().encode(str);
        var chunk = 0x8000;
        var parts = [];
        for (var i = 0; i < bytes.length; i += chunk) {
            parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + chunk)));
        }
        return btoa(parts.join(''));
    }

    function decodeBase64Utf8(b64) {
        var bin = atob(b64);
        var bytes = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
        return new TextDecoder().decode(bytes);
    }

    function djb2(str) {
        var hash = 5381;
        for (var i = 0; i < str.length; i++) {
            hash = ((hash << 5) + hash + str.charCodeAt(i)) >>> 0;
        }
        return hash.toString(36);
    }

    // ---------- 本地数据打包 / 应用 ----------

    async function collectLocalData() {
        await ensureDB();
        var videos = await videoDB.getAllVideos();
        var edges = [];
        var graph = {};
        try { edges = (await videoDB.loadRelationsEdges()) || []; } catch (e) { warn('读取关系边失败', e); }
        try { graph = (await videoDB.listAllGraphData()) || {}; } catch (e) { warn('读取图谱数据失败', e); }

        // 分类（存于 localStorage.videoCategories；不同步的话其他设备上视频会「不在任何分类里」）
        var categories = [];
        try {
            var rawCats = localStorage.getItem('videoCategories');
            categories = rawCats ? JSON.parse(rawCats) : [];
        } catch (e) { warn('读取分类数据失败', e); }
        if (!Array.isArray(categories)) categories = [];

        // 管理员设置（B站爬取的接口地址等）：不同步的话换设备就「爬取不了」，
        // 用户会以为功能坏了。这些是管理员配置，游客端只读，覆盖是安全的。
        var settings = {};
        try {
            var vApi = localStorage.getItem('videoApiUrl');
            var aApi = localStorage.getItem('articleApiUrl');
            if (vApi) settings.videoApiUrl = vApi;
            if (aApi) settings.articleApiUrl = aApi;
        } catch (e) { warn('读取接口设置失败', e); }

        // 去掉个人数据（userTags）后再上传
        var items = videos.map(function (v) {
            var o = (typeof v.toObject === 'function') ? v.toObject() : Object.assign({}, v);
            PERSONAL_KEYS.forEach(function (k) { delete o[k]; });
            return o;
        });

        return { videos: items, relationsEdges: edges, graph: graph, categories: categories, settings: settings };
    }

    async function buildPayload() {
        var local = await collectLocalData();
        var payload = {
            schema: SCHEMA_VERSION,
            updatedAt: Date.now(),
            counts: {
                videos: local.videos.length,
                edges: (local.relationsEdges || []).length,
                graphKeys: Object.keys(local.graph || {}).length,
                categories: (local.categories || []).length
            },
            videos: local.videos,
            relationsEdges: local.relationsEdges || [],
            graph: local.graph || {},
            categories: local.categories || [],
            settings: local.settings || {}
        };
        return payload;
    }

    async function fingerprint() {
        var local = await collectLocalData();
        var sb = [];
        local.videos.forEach(function (v) {
            sb.push(v.id + '|' + (v.updateDate || 0) + '|' + (v.title || '') + '|' + (v.url || ''));
        });
        sb.push('#edges=' + (local.relationsEdges || []).length);
        sb.push('#cats=' + JSON.stringify(local.categories || []));
        sb.push('#set=' + JSON.stringify(local.settings || {}));
        Object.keys(local.graph || {}).sort().forEach(function (k) {
            sb.push('#g=' + k + ':' + JSON.stringify(local.graph[k]).length);
        });
        return djb2(sb.join('\n'));
    }

    async function ensureDB() {
        if (typeof initVideoDB === 'function') {
            await initVideoDB();
        } else if (typeof videoDB !== 'undefined' && videoDB && videoDB.init) {
            await videoDB.init();
        }
        if (typeof videoDB === 'undefined' || !videoDB) throw new Error('数据库未就绪');
        return videoDB;
    }

    /**
     * 用线上数据覆盖本地库（保留点赞 / userTags 等个人数据）
     */
    async function applyPayload(payload, opts) {
        opts = opts || {};
        await ensureDB();

        var remoteItems = (payload && Array.isArray(payload.videos)) ? payload.videos : [];
        var localRaw = [];
        try { localRaw = (await videoDB.getAllRawVideos()) || []; } catch (e) { localRaw = []; }
        var localReal = localRaw.filter(function (v) { return v && !v._isSystem; });

        // 保护：线上数据为空但本地有数据时，拒绝覆盖（避免误发布空数据清空所有人）
        if (!opts.allowEmpty && remoteItems.length === 0 && localReal.length > 0) {
            throw new Error('线上数据为空，已跳过覆盖本地数据（如需强制，请勾选「允许空数据覆盖」）');
        }

        // 保留本机的用户关键词
        var userTagsMap = {};
        localRaw.forEach(function (v) {
            if (v && Array.isArray(v.userTags) && v.userTags.length) userTagsMap[v.id] = v.userTags;
        });

        var items = remoteItems.map(function (raw) {
            var o = Object.assign({}, raw);
            if (!o.id) o.id = 'ks_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);
            o.type = o.type === 'article' ? 'article' : 'video';
            o.title = o.title || '';
            o.url = o.url || '';
            o.cover = o.cover || '';
            o.desc = o.desc || '';
            o.tags = Array.isArray(o.tags) ? o.tags : [];
            o.userTags = userTagsMap[o.id] || [];
            o.addDate = o.addDate || Date.now();
            o.updateDate = o.updateDate || o.addDate;
            return o;
        });

        var graph = (payload && payload.graph) || {};
        var edges = (payload && payload.relationsEdges) || [];

        await videoDB.replaceAllGraphData(graph);
        await videoDB.replaceAllContent(items);
        await videoDB.saveRelationsEdges(edges);

        // 分类：线上为权威（分类只有管理员能建，游客没有自己的分类，覆盖是安全的）
        var categories = (payload && Array.isArray(payload.categories)) ? payload.categories : null;
        if (categories) {
            try {
                localStorage.setItem('videoCategories', JSON.stringify(categories));
                // UI 已存在时立即重新载入（启动时 UIManager 还没初始化，会自动读到这份数据）
                if (typeof uiManager !== 'undefined' && uiManager && typeof uiManager.loadCategories === 'function') {
                    uiManager.loadCategories();
                }
            } catch (e) { warn('写入分类数据失败', e); }
        }

        // 管理员设置（B站接口地址）：非空才覆盖，避免把本机已配好的值清掉
        var settings = (payload && payload.settings) || null;
        if (settings) {
            try {
                if (settings.videoApiUrl) localStorage.setItem('videoApiUrl', settings.videoApiUrl);
                if (settings.articleApiUrl) localStorage.setItem('articleApiUrl', settings.articleApiUrl);
                if (typeof uiManager !== 'undefined' && uiManager && typeof uiManager.loadApiSettings === 'function') {
                    uiManager.loadApiSettings();
                }
            } catch (e) { warn('写入接口设置失败', e); }
        }

        var updatedAt = Number(payload && payload.updatedAt) || Date.now();
        lsSet(LS.appliedAt, updatedAt);
        lsSet(LS.remoteAt, updatedAt);
        lsSet(LS.fingerprint, await fingerprint());

        log('已应用线上数据：' + items.length + ' 条内容，' + edges.length + ' 条关系，' +
            Object.keys(graph).length + ' 组图谱数据，' + (categories ? categories.length : 0) + ' 个分类');
        return {
            videos: items.length,
            edges: edges.length,
            graphKeys: Object.keys(graph).length,
            categories: categories ? categories.length : 0,
            updatedAt: updatedAt
        };
    }

    /**
     * 启动时的自动同步：有新版本就应用
     */
    async function syncOnStartup(opts) {
        opts = opts || {};
        var result = { applied: false, skipped: false, reason: '', payload: null, source: null };
        try {
            if (typeof navigator !== 'undefined' && navigator.onLine === false) {
                result.skipped = true; result.reason = 'offline';
                return result;
            }

            await ensureDB();
            var cfg = getConfig();
            var appliedAt = Number(lsGet(LS.appliedAt, '0')) || 0;
            var localRaw = (await videoDB.getAllRawVideos()) || [];
            var localCount = localRaw.filter(function (v) { return v && !v._isSystem; }).length;

            // 轻量探针：只拉几百字节的 version.json。线上版本与本地一致 → 直接跳过，
            // 不必下载全量 data.json（实测大库全量文件数 MB，慢链路下要 30 秒以上）
            var probe = await probeRemoteVersion(cfg, { timeout: opts.probeTimeout || 8000 });
            if (probe && probe.updatedAt) {
                lsSet(LS.remoteAt, probe.updatedAt);
                if (probe.updatedAt === appliedAt && localCount > 0) {
                    lsSet(LS.lastError, '');   // 探针确认一致：清除历史失败标记
                    result.skipped = true; result.reason = 'up-to-date';
                    return result;
                }
            }

            // 管理员保护：本地有未发布的改动时，绝不用线上数据覆盖本地，避免未发布内容丢失
            if (isDeveloper() && localCount > 0) {
                var publishedFp = lsGet(LS.fingerprint, '');
                var currentFp = await fingerprint();
                if (!publishedFp || publishedFp !== currentFp) {
                    result.skipped = true;
                    result.reason = 'local-unpublished';
                    log('检测到本地有未发布的改动，已跳过自动覆盖（请到「云同步」面板发布后再拉取）');
                    return result;
                }
            }

            // 全量拉取：并行竞速所有数据源（探针缺失或显示有更新时才走到这里）
            var fetched = await fetchRemote(cfg, { timeout: opts.timeout || 45000 });
            result.payload = fetched.payload;
            result.source = fetched.source;
            lsSet(LS.remoteAt, Number(fetched.payload.updatedAt) || 0);

            var applied = await applyPayload(fetched.payload, { allowEmpty: localCount === 0 });
            result.applied = true;
            result.stats = applied;
            return result;
        } catch (e) {
            result.error = e;
            result.reason = e && e.message ? e.message : String(e);
            warn('自动同步未成功：' + result.reason);
            // 记录最近一次同步失败原因，供云同步面板展示（成功/跳过时清除）
            lsSet(LS.lastError, String(result.reason).slice(0, 300));
            return result;
        }
        lsSet(LS.lastError, '');
        return result;
    }

    // ---------- 封面外置（发布时把 base64 封面压成独立文件） ----------

    /**
     * 把 base64 封面压到指定宽度（默认 400px）的 WebP。
     * 压缩后反而更大时保留原图，保证不劣化。
     */
    function compressCover(dataUrl, maxWidth, quality) {
        return new Promise(function (resolve) {
            try {
                var img = new Image();
                img.onload = function () {
                    try {
                        var scale = Math.min(1, maxWidth / img.naturalWidth);
                        var w = Math.max(1, Math.round(img.naturalWidth * scale));
                        var h = Math.max(1, Math.round(img.naturalHeight * scale));
                        var cv = document.createElement('canvas');
                        cv.width = w;
                        cv.height = h;
                        cv.getContext('2d').drawImage(img, 0, 0, w, h);
                        var out = cv.toDataURL('image/webp', quality);
                        var newB64 = (out.split(',')[1] || '');
                        var origB64 = (dataUrl.split(',')[1] || '');
                        var mime = (dataUrl.match(/^data:([^;]+)/) || [])[1] || 'image/webp';
                        if (!newB64) { resolve(null); return; }
                        if (newB64.length < origB64.length) {
                            resolve({ base64: newB64, ext: 'webp' });
                        } else {
                            var ext = { 'image/webp': 'webp', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png' }[mime] || 'webp';
                            resolve({ base64: origB64, ext: ext });
                        }
                    } catch (e) { resolve(null); }
                };
                img.onerror = function () { resolve(null); };
                img.src = dataUrl;
            } catch (e) { resolve(null); }
        });
    }

    /**
     * 扫描 payload 里的 base64 封面：压缩后转为 covers/<id>.webp，cover 字段改成相对路径。
     * 压缩失败时保留原 base64（宁可文件大，也不丢图）。
     */
    async function externalizeCovers(payload) {
        var files = [];
        var mapping = [];
        var changed = 0;
        var kept = 0;
        var videos = (payload && payload.videos) || [];
        for (var i = 0; i < videos.length; i++) {
            var v = videos[i];
            var c = v && v.cover;
            if (!c || typeof c !== 'string' || c.indexOf('data:') !== 0) continue;
            var r = await compressCover(c, 400, 0.75);
            if (!r) { kept++; continue; }
            var id = String(v.id || ('item_' + i)).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 80);
            var path = 'covers/' + id + '.' + r.ext;
            files.push({ path: path, base64: r.base64 });
            v.cover = path;
            mapping.push({ id: v.id, cover: path });
            changed++;
        }
        return { files: files, changed: changed, kept: kept, mapping: mapping };
    }

    // ---------- GitHub Git Data API（多文件一次提交） ----------

    async function ghApi(cfg, path, opts) {
        opts = opts || {};
        var headers = {
            'Authorization': 'Bearer ' + cfg.token,
            'Accept': 'application/vnd.github+json'
        };
        if (opts.body) headers['Content-Type'] = 'application/json';
        var res = await fetch('https://api.github.com/repos/' + cfg.repo + path, {
            method: opts.method || 'GET',
            headers: headers,
            body: opts.body ? JSON.stringify(opts.body) : undefined,
            cache: 'no-store'
        });
        if (!res.ok) {
            var detail = '';
            try { var j = await res.json(); detail = (j && j.message) ? j.message : ''; } catch (e) {}
            throw new Error('GitHub API ' + res.status + (detail ? ' - ' + detail : ''));
        }
        return res.json();
    }

    /**
     * 用 Git Data API 把多个文件合成一条 commit（避免几百次单独提交）
     */
    async function commitFiles(cfg, files, message) {
        var ref = await ghApi(cfg, '/git/ref/heads/' + encodeURIComponent(cfg.branch));
        var baseCommit = ref.object.sha;
        var commit = await ghApi(cfg, '/git/commits/' + baseCommit);
        var baseTree = commit.tree.sha;

        var tree = [];
        for (var i = 0; i < files.length; i++) {
            var blob = await ghApi(cfg, '/git/blobs', {
                method: 'POST',
                body: { content: files[i].base64, encoding: 'base64' }
            });
            tree.push({ path: files[i].path, mode: '100644', type: 'blob', sha: blob.sha });
        }

        var newTree = await ghApi(cfg, '/git/trees', {
            method: 'POST',
            body: { base_tree: baseTree, tree: tree }
        });
        var newCommit = await ghApi(cfg, '/git/commits', {
            method: 'POST',
            body: { message: message, tree: newTree.sha, parents: [baseCommit] }
        });
        await ghApi(cfg, '/git/refs/heads/' + encodeURIComponent(cfg.branch), {
            method: 'PATCH',
            body: { sha: newCommit.sha, force: false }
        });
        return newCommit.sha;
    }

    // ---------- 维护模式 ----------

    var MAINT_PATH = 'maintenance.json';
    var DEFAULT_MAINT_MSG = '该网站正在维护，请稍等，或联系 B 站「比翼苍穹」';

    /**
     * 开关维护模式：写仓库根目录 maintenance.json（几十字节）。
     * 访客端 index.html 的内联脚本会在渲染前拉这个文件，命中就直接铺维护遮罩，
     * 不用等 1MB 的 data.json，所以开关能秒级生效。
     * 管理员（本机已开开发者模式）不受影响，不会被自己关在维护页外。
     */
    async function setMaintenance(enabled, message) {
        var cfg = getConfig();
        if (!cfg.token) throw new Error('尚未配置 GitHub Token，无法切换维护模式');

        var data = {
            enabled: !!enabled,
            message: message || DEFAULT_MAINT_MSG,
            updatedAt: Date.now()
        };
        var api = 'https://api.github.com/repos/' + cfg.repo + '/contents/' + MAINT_PATH;
        var sha = null;
        try {
            var metaRes = await fetch(api + '?ref=' + encodeURIComponent(cfg.branch), {
                headers: { 'Authorization': 'Bearer ' + cfg.token, 'Accept': 'application/vnd.github+json' },
                cache: 'no-store'
            });
            if (metaRes.ok) {
                var meta = await metaRes.json();
                sha = meta && meta.sha ? meta.sha : null;
            }
        } catch (e) { /* 文件可能还不存在 */ }

        var body = {
            message: (enabled ? 'chore: 开启维护模式' : 'chore: 关闭维护模式'),
            content: encodeBase64Utf8(JSON.stringify(data)),
            branch: cfg.branch
        };
        if (sha) body.sha = sha;

        var res = await fetch(api, {
            method: 'PUT',
            headers: {
                'Authorization': 'Bearer ' + cfg.token,
                'Accept': 'application/vnd.github+json',
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(body)
        });
        if (!res.ok) {
            var detail = '';
            try { var j = await res.json(); detail = (j && j.message) ? j.message : ''; } catch (e) {}
            throw new Error('维护模式写入失败：HTTP ' + res.status + (detail ? ' - ' + detail : ''));
        }

        try { localStorage.setItem('kbMaintenance', JSON.stringify(data)); } catch (e) {}
        log(enabled ? '已开启维护模式（普通访客只看到维护提示）' : '已关闭维护模式');
        return data;
    }

    async function getMaintenance() {
        var cfg = getConfig();
        try {
            var res = await fetch('https://api.github.com/repos/' + cfg.repo + '/contents/' + MAINT_PATH +
                '?ref=' + encodeURIComponent(cfg.branch), {
                headers: { 'Accept': 'application/vnd.github+json' },
                cache: 'no-store'
            });
            if (!res.ok) return { enabled: false };
            var j = await res.json();
            var text = decodeBase64Utf8(String(j.content || '').replace(/\n/g, ''));
            var parsed = JSON.parse(text);
            return parsed && typeof parsed.enabled !== 'undefined' ? parsed : { enabled: false };
        } catch (e) {
            return { enabled: false };
        }
    }

    // ---------- 发布 ----------

    /**
     * 合并发布：线上已有的内容一律保留，同一条以本地为准。
     * 起因：多台设备各自发布时整包覆盖，出现过 1030 → 1026 → 1055 的来回回退，
     * 刚加的内容会被另一台设备的旧数据冲掉。
     * opts.fullReplace = true 时才整包覆盖（明确要删东西的场景）。
     */
    async function mergeRemotePayload(payload, cfg, opts) {
        opts = opts || {};
        if (opts.fullReplace) return payload;
        var remote = null;
        try {
            var fetched = await fetchRemote(cfg, { timeout: 30000 });
            remote = fetched && fetched.payload;
        } catch (e) {
            log('合并前读取线上数据失败，本次按本地数据发布：' + e.message);
            return payload;
        }
        if (!remote || !Array.isArray(remote.videos) || !remote.videos.length) return payload;

        var added = { videos: 0, edges: 0, categories: 0, graph: 0 };

        // 1) 内容：按 id 取并集，本地同 id 的优先（本机改过）
        var seenVideo = {};
        payload.videos.forEach(function (v) { if (v && v.id) seenVideo[String(v.id)] = true; });
        remote.videos.forEach(function (v) {
            if (!v || !v.id) return;
            var id = String(v.id);
            if (seenVideo[id]) return;
            seenVideo[id] = true;
            payload.videos.push(v);
            added.videos++;
        });

        // 2) 关系边：按 source|target|label 去重（不同设备生成的 edge id 不一致，不能用 id）
        payload.relationsEdges = payload.relationsEdges || [];
        var seenEdge = {};
        payload.relationsEdges.forEach(function (e) {
            seenEdge[String(e.source || '') + '>' + String(e.target || '') + '>' + String(e.label || '')] = true;
        });
        (remote.relationsEdges || []).forEach(function (e) {
            if (!e) return;
            var k = String(e.source || '') + '>' + String(e.target || '') + '>' + String(e.label || '');
            if (seenEdge[k]) return;
            seenEdge[k] = true;
            payload.relationsEdges.push(e);
            added.edges++;
        });

        // 3) 分类：按 id 合并，成员取并集
        payload.categories = payload.categories || [];
        var catIndex = {};
        payload.categories.forEach(function (c) { if (c && c.id) catIndex[String(c.id)] = c; });
        (remote.categories || []).forEach(function (c) {
            if (!c || !c.id) return;
            var id = String(c.id);
            var localCat = catIndex[id];
            if (!localCat) {
                payload.categories.push(c);
                catIndex[id] = c;
                added.categories++;
                return;
            }
            var seenMember = {};
            (localCat.videoIds || []).forEach(function (x) { seenMember[String(x)] = true; });
            var mergedIds = (localCat.videoIds || []).slice();
            (c.videoIds || []).forEach(function (x) {
                if (!seenMember[String(x)]) { seenMember[String(x)] = true; mergedIds.push(x); }
            });
            localCat.videoIds = mergedIds;
        });

        // 4) 图谱：本地没有的键直接用线上的
        payload.graph = payload.graph || {};
        Object.keys(remote.graph || {}).forEach(function (k) {
            if (typeof payload.graph[k] === 'undefined') {
                payload.graph[k] = remote.graph[k];
                added.graph++;
            }
        });

        // 5) 管理员设置：本地为空时用线上的
        if (!payload.settings || !payload.settings.videoApiUrl) {
            payload.settings = Object.assign({}, remote.settings || {}, payload.settings || {});
        }

        if (added.videos || added.edges || added.categories || added.graph) {
            log('合并线上数据：新增 ' + added.videos + ' 条内容 / ' + added.edges + ' 条关系 / ' +
                added.categories + ' 个分类 / ' + added.graph + ' 组图谱（不会被本机覆盖掉）');
        } else {
            log('线上数据已全部包含在本次发布中，无需合并');
        }

        payload.counts = payload.counts || {};
        payload.counts.videos = payload.videos.length;
        payload.counts.edges = payload.relationsEdges.length;
        payload.counts.categories = payload.categories.length;
        payload.counts.graphKeys = Object.keys(payload.graph).length;
        payload.merged = added;
        return payload;
    }

    /**
     * 发布后自检：data.json 里引用的 covers/ 文件在仓库里是否真的存在。
     * 之前出现过「data.json 引用了 443 张 covers/xxx.webp，但仓库里 covers/ 是空的」，
     * 结果所有封面 404；这个检查会直接把缺失数量报出来。
     */
    async function auditCoverFiles(cfg, payload) {
        var need = {};
        var referenced = 0;
        (payload.videos || []).forEach(function (v) {
            var c = v && v.cover;
            if (typeof c === 'string' && c.indexOf('covers/') === 0) {
                need[c.split('/').pop()] = true;
                referenced++;
            }
        });
        var unique = Object.keys(need).length;
        if (!unique) return { referenced: 0, unique: 0, missing: 0 };
        try {
            var res = await fetch('https://api.github.com/repos/' + cfg.repo + '/contents/covers?ref=' +
                encodeURIComponent(cfg.branch), {
                headers: { 'Authorization': 'Bearer ' + cfg.token, 'Accept': 'application/vnd.github+json' },
                cache: 'no-store'
            });
            if (!res.ok) return { referenced: referenced, unique: unique, missing: -1, error: 'HTTP ' + res.status };
            var list = await res.json();
            var have = {};
            (Array.isArray(list) ? list : []).forEach(function (it) { if (it && it.name) have[it.name] = true; });
            var missing = Object.keys(need).filter(function (n) { return !have[n]; }).length;
            return { referenced: referenced, unique: unique, missing: missing };
        } catch (e) {
            return { referenced: referenced, unique: unique, missing: -1, error: e.message };
        }
    }

    async function publish(opts) {
        opts = opts || {};
        var cfg = getConfig();
        if (!cfg.token) throw new Error('尚未配置 GitHub Token，无法发布');

        if (!opts.skipRemoteCheck) {
            try {
                // 先用轻量探针判断；探针不可用时回退全量拉取
                var remoteAt = 0;
                var probe = await probeRemoteVersion(cfg, { timeout: 8000 });
                if (probe && probe.updatedAt) {
                    remoteAt = probe.updatedAt;
                } else {
                    var fetched = await fetchRemote(cfg, { timeout: 45000 });
                    remoteAt = Number(fetched.payload.updatedAt) || 0;
                }
                var appliedAt = Number(lsGet(LS.appliedAt, '0')) || 0;
                // 线上比本地已知版本新：以前这里直接抛 REMOTE_NEWER 阻断发布，
                // 结果是「点了发布没反应 / 报错」，用户只能反复点、反复覆盖。
                // 现在改成不阻断，交给下面的 mergeRemotePayload 自动并集合并。
                if (remoteAt && remoteAt > appliedAt && !opts.force) {
                    log('线上有更新的版本（' + formatTime(remoteAt) + '），本次发布会自动合并线上内容，不会覆盖掉');
                }
            } catch (err) {
                // 拉取失败（比如 data.json 还不存在）不阻塞发布
                log('发布前检查线上数据失败，继续发布：' + err.message);
            }
        }

        var payload = await buildPayload();

        // 先与线上并集合并，再外置封面：多端发布不会互相覆盖，
        // 线上独有的条目（另一台设备加的内容）会被保留下来
        payload = await mergeRemotePayload(payload, cfg, opts);

        // 新增内容里的 base64 封面先压成独立文件（covers/<id>.webp），
        // 否则每加一条内容 data.json 就会再膨胀几十 KB，迟早重新变成 10MB 级
        var coverRes = await externalizeCovers(payload);
        if (coverRes.changed) {
            log('已把 ' + coverRes.changed + ' 张内嵌封面压缩为独立文件' +
                (coverRes.kept ? '（' + coverRes.kept + ' 张压缩失败，已保留原样）' : ''));
        }

        var json = JSON.stringify(payload);

        // 体积保护：GitHub 单文件上限 100MB，超过 25MB 时自动剔除 base64 封面
        var strippedCovers = 0;
        var sizeBytes = new Blob([json]).size;
        if (sizeBytes > 25 * 1024 * 1024) {
            warn('数据体积过大（' + (sizeBytes / 1024 / 1024).toFixed(1) + 'MB），自动剔除 base64 封面');
            payload.videos = payload.videos.map(function (v) {
                if (v.cover && typeof v.cover === 'string' && v.cover.indexOf('data:') === 0) {
                    strippedCovers++;
                    var o = Object.assign({}, v);
                    o.cover = '';
                    return o;
                }
                return v;
            });
            json = JSON.stringify(payload);
            sizeBytes = new Blob([json]).size;
        }
        if (sizeBytes > 90 * 1024 * 1024) {
            throw new Error('数据体积 ' + (sizeBytes / 1024 / 1024).toFixed(1) + 'MB，超过 GitHub 单文件上限，发布已中止');
        }

        var api = 'https://api.github.com/repos/' + cfg.repo + '/contents/' + cfg.path;
        var sha = null;
        try {
            var metaRes = await fetch(api + '?ref=' + encodeURIComponent(cfg.branch), {
                headers: { 'Authorization': 'Bearer ' + cfg.token, 'Accept': 'application/vnd.github+json' },
                cache: 'no-store'
            });
            if (metaRes.ok) {
                var meta = await metaRes.json();
                sha = meta && meta.sha ? meta.sha : null;
            }
        } catch (e) { /* 忽略：文件可能不存在 */ }

        var now = new Date();
        var pad = function (n) { return n < 10 ? '0' + n : '' + n; };
        var stamp = now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate()) + ' ' + pad(now.getHours()) + ':' + pad(now.getMinutes());
        var message = 'chore(data): 更新知识库数据 ' + payload.videos.length + ' 条 @ ' + stamp;
        var versionPath = String(cfg.path || 'data.json').replace(/[^/]+$/, 'version.json');
        var versionJson = JSON.stringify({ updatedAt: payload.updatedAt, count: payload.videos.length });

        if (coverRes.files.length > 0 && versionPath !== String(cfg.path)) {
            // 有新增封面：封面 + data.json + version.json 合成一条 commit（避免几百次单独提交）
            var batchFiles = coverRes.files.concat([
                { path: cfg.path, base64: encodeBase64Utf8(json) },
                { path: versionPath, base64: encodeBase64Utf8(versionJson) }
            ]);
            var commitSha = await commitFiles(cfg, batchFiles, message);
            log('已提交 ' + batchFiles.length + ' 个文件（1 条 commit）：' + String(commitSha).slice(0, 8));
        } else {
        var body = {
            message: message,
            content: encodeBase64Utf8(json),
            branch: cfg.branch
        };
        if (sha) body.sha = sha;

        var res = await fetch(api, {
            method: 'PUT',
            headers: {
                'Authorization': 'Bearer ' + cfg.token,
                'Accept': 'application/vnd.github+json',
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(body)
        });

        if (!res.ok) {
            var detail = '';
            try { var j = await res.json(); detail = (j && j.message) ? j.message : ''; } catch (e) {}
            throw new Error('提交失败：HTTP ' + res.status + (detail ? ' - ' + detail : ''));
        }

        // 同步发布轻量版本探针 version.json（几百字节）：
        // 其他设备启动时先探测它即可判断是否有更新，无需下载全量 data.json
        try {
            var versionPath = String(cfg.path || 'data.json').replace(/[^/]+$/, 'version.json');
            if (versionPath !== String(cfg.path)) {
                var vApi = 'https://api.github.com/repos/' + cfg.repo + '/contents/' + versionPath;
                var vSha = null;
                try {
                    var vMetaRes = await fetch(vApi + '?ref=' + encodeURIComponent(cfg.branch), {
                        headers: { 'Authorization': 'Bearer ' + cfg.token, 'Accept': 'application/vnd.github+json' },
                        cache: 'no-store'
                    });
                    if (vMetaRes.ok) {
                        var vMeta = await vMetaRes.json();
                        vSha = vMeta && vMeta.sha ? vMeta.sha : null;
                    }
                } catch (e) { /* 文件可能不存在 */ }
                var vBody = {
                    message: 'chore(data): 更新版本探针 @ ' + stamp,
                    content: encodeBase64Utf8(JSON.stringify({ updatedAt: payload.updatedAt, count: payload.videos.length })),
                    branch: cfg.branch
                };
                if (vSha) vBody.sha = vSha;
                await fetch(vApi, {
                    method: 'PUT',
                    headers: {
                        'Authorization': 'Bearer ' + cfg.token,
                        'Accept': 'application/vnd.github+json',
                        'Content-Type': 'application/json'
                    },
                    body: JSON.stringify(vBody)
                });
            }
        } catch (e) {
            warn('version.json 写入失败（不影响数据发布，探针将退回全量拉取）: ' + e.message);
        }
        }

        // 把外置后的封面路径写回本地库，避免下次发布重复压缩、重复上传同一批封面
        if (coverRes.mapping && coverRes.mapping.length) {
            try {
                for (var mi = 0; mi < coverRes.mapping.length; mi++) {
                    await videoDB.updateVideo(coverRes.mapping[mi].id, { cover: coverRes.mapping[mi].cover });
                }
                if (typeof coreService !== 'undefined' && coreService) {
                    await coreService.refreshVideoCache();
                }
                log('已把 ' + coverRes.mapping.length + ' 条封面路径写回本地库');
            } catch (e) { warn('回写封面路径失败（不影响已发布数据）: ' + e.message); }
        }

        lsSet(LS.publishedAt, payload.updatedAt);
        lsSet(LS.remoteAt, payload.updatedAt);
        lsSet(LS.appliedAt, payload.updatedAt);
        lsSet(LS.fingerprint, await fingerprint());

        // 刷新 jsDelivr 缓存（失败不影响发布结果）
        var purged = false;
        try {
            var purgeRes = await fetch('https://purge.jsdelivr.net/gh/' + cfg.repo + '@' + cfg.branch + '/' + cfg.path, { method: 'POST' });
            purged = purgeRes.ok;
        } catch (e) {}

        // 封面完整性自检：避免「data.json 引用了 covers/，但文件没传上去」导致整站破图
        var coverAudit = await auditCoverFiles(cfg, payload);
        if (coverAudit.missing > 0) {
            warn('封面文件缺失：data.json 引用了 ' + coverAudit.unique + ' 个 covers/ 文件，仓库里缺 ' +
                coverAudit.missing + ' 个（访客会看到破图，需要把 covers 目录补传）');
        } else if (coverAudit.missing === 0 && coverAudit.unique) {
            log('封面自检通过：' + coverAudit.unique + ' 个 covers/ 文件全部存在');
        }

        return {
            updatedAt: payload.updatedAt,
            videos: payload.videos.length,
            edges: payload.relationsEdges.length,
            graphKeys: Object.keys(payload.graph).length,
            categories: payload.categories.length,
            sizeKB: Math.round(sizeBytes / 1024),
            strippedCovers: strippedCovers,
            covers: coverRes.changed,
            coverAudit: coverAudit,
            merged: payload.merged || null,
            purged: purged
        };
    }

    async function pullFromRemote(opts) {
        opts = opts || {};
        var cfg = getConfig();
        var fetched = await fetchRemote(cfg, { timeout: opts.timeout || 45000 });
        var stats = await applyPayload(fetched.payload, { allowEmpty: !!opts.allowEmpty });
        return { stats: stats, source: fetched.source };
    }

    async function getStatus() {
        await ensureDB();
        var cfg = getConfig();
        var videos = await videoDB.getAllVideos();
        var fp = await fingerprint();
        var publishedFp = lsGet(LS.fingerprint, '');
        return {
            configured: !!cfg.token,
            repo: cfg.repo,
            branch: cfg.branch,
            path: cfg.path,
            localCount: videos.length,
            categoryCount: (await collectLocalData()).categories.length,
            remoteUpdatedAt: Number(lsGet(LS.remoteAt, '0')) || 0,
            appliedUpdatedAt: Number(lsGet(LS.appliedAt, '0')) || 0,
            publishedAt: Number(lsGet(LS.publishedAt, '0')) || 0,
            hasUnpublished: publishedFp ? (publishedFp !== fp) : (videos.length > 0),
            lastError: lsGet(LS.lastError, '') || '',
            lastSource: lsGet(LS.lastSource, '') || ''
        };
    }

    // ---------- 提示条 ----------

    function toast(message, type, duration) {
        try {
            if (typeof uiManager !== 'undefined' && uiManager && typeof uiManager.showToast === 'function') {
                uiManager.showToast(message, type || 'info');
                return;
            }
        } catch (e) {}
        var el = document.createElement('div');
        var bg = type === 'error' ? '#e74c3c' : (type === 'success' ? '#27ae60' : '#34495e');
        el.textContent = message;
        el.style.cssText = 'position:fixed;right:20px;bottom:24px;z-index:999999;max-width:60vw;background:' + bg +
            ';color:#fff;padding:12px 16px;border-radius:8px;box-shadow:0 6px 20px rgba(0,0,0,.2);font-size:14px;line-height:1.5;opacity:0;transition:opacity .3s;white-space:pre-wrap;';
        document.body.appendChild(el);
        requestAnimationFrame(function () { el.style.opacity = '1'; });
        setTimeout(function () {
            el.style.opacity = '0';
            setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 300);
        }, duration || 4000);
    }

    function formatTime(ts) {
        if (!ts) return '未知';
        var d = new Date(Number(ts));
        if (isNaN(d.getTime())) return '未知';
        var pad = function (n) { return n < 10 ? '0' + n : '' + n; };
        return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
    }

    // ---------- 管理员面板 ----------

    function isDeveloper() {
        try { return localStorage.getItem('developerMode') === 'true'; } catch (e) { return false; }
    }

    function injectStyles() {
        if (document.getElementById('kbsync-style')) return;
        var css = [
            '.kbsync-mask{position:fixed;inset:0;background:rgba(0,0,0,.45);z-index:999990;display:flex;align-items:center;justify-content:center;padding:20px;}',
            '.kbsync-modal{background:#fff;color:#2c3e50;border-radius:12px;max-width:520px;width:100%;max-height:86vh;overflow:auto;padding:22px 24px;box-shadow:0 18px 50px rgba(0,0,0,.25);font-size:14px;line-height:1.7;}',
            '.kbsync-modal h3{margin:0 0 14px;font-size:18px;}',
            '.kbsync-row{margin-bottom:12px;}',
            '.kbsync-row label{display:block;font-size:12px;color:#7f8c8d;margin-bottom:4px;}',
            '.kbsync-row input{width:100%;box-sizing:border-box;padding:8px 10px;border:1px solid #dcdfe6;border-radius:6px;font-size:13px;font-family:inherit;}',
            '.kbsync-status{background:#f7f9fa;border:1px solid #eaeef0;border-radius:8px;padding:10px 12px;margin-bottom:14px;font-size:13px;}',
            '.kbsync-status b{color:#2c3e50;}',
            '.kbsync-btns{display:flex;gap:8px;flex-wrap:wrap;margin-top:14px;}',
            '.kbsync-btns button{border:none;border-radius:6px;padding:9px 14px;font-size:13px;cursor:pointer;font-family:inherit;}',
            '.kbsync-btn-primary{background:#3498db;color:#fff;}',
            '.kbsync-btn-warn{background:#e67e22;color:#fff;}',
            '.kbsync-btn-ghost{background:#ecf0f1;color:#34495e;}',
            '.kbsync-btn-danger{background:#e74c3c;color:#fff;}',
            '.kbsync-log{margin-top:14px;background:#1e272e;color:#dfe6e9;border-radius:8px;padding:10px 12px;font-size:12px;max-height:180px;overflow:auto;white-space:pre-wrap;font-family:Consolas,Monaco,monospace;}',
            '.kbsync-hint{font-size:12px;color:#95a5a6;margin-top:8px;}'
        ].join('');
        var style = document.createElement('style');
        style.id = 'kbsync-style';
        style.textContent = css;
        document.head.appendChild(style);
    }

    function openPanel() {
        injectStyles();
        if (document.getElementById('kbsync-modal')) return;
        var cfg = getConfig();

        var mask = document.createElement('div');
        mask.className = 'kbsync-mask';
        mask.id = 'kbsync-modal';
        mask.innerHTML = [
            '<div class="kbsync-modal">',
            '  <h3>云同步（发布内容到线上）</h3>',
            '  <div class="kbsync-status" id="kbsync-status">正在读取状态…</div>',
            '  <div class="kbsync-row"><label>GitHub 仓库（owner/repo）</label><input id="kbsync-repo" value="' + cfg.repo + '"></div>',
            '  <div class="kbsync-row"><label>分支</label><input id="kbsync-branch" value="' + cfg.branch + '"></div>',
            '  <div class="kbsync-row"><label>数据文件路径</label><input id="kbsync-path" value="' + cfg.path + '"></div>',
            '  <div class="kbsync-row"><label>GitHub Token（fine-grained，仅该仓库 Contents 读写；只存本机浏览器）</label><input id="kbsync-token" type="password" placeholder="github_pat_..." value="' + cfg.token + '"></div>',
            '  <div class="kbsync-btns">',
            '    <button class="kbsync-btn-primary" id="kbsync-publish">发布到线上（自动合并）</button>',
            '    <button class="kbsync-btn-warn" id="kbsync-pull">从线上拉取并覆盖本地</button>',
            '    <button class="kbsync-btn-ghost" id="kbsync-check">检测线上更新</button>',
            '    <button class="kbsync-btn-ghost" id="kbsync-maint">开启维护模式</button>',
            '    <button class="kbsync-btn-ghost" id="kbsync-save">仅保存配置</button>',
            '    <button class="kbsync-btn-danger" id="kbsync-clear">清除 Token</button>',
            '    <button class="kbsync-btn-ghost" id="kbsync-close">关闭</button>',
            '  </div>',
            '  <div class="kbsync-log" id="kbsync-log"></div>',
            '  <div class="kbsync-hint">发布后，任何设备刷新页面都会自动拉取最新数据；游客为只读，点赞与用户关键词保留在各人本机。</div>',
            '</div>'
        ].join('');

        document.body.appendChild(mask);

        var logBox = mask.querySelector('#kbsync-log');
        var statusBox = mask.querySelector('#kbsync-status');
        var writeLog = function (line) {
            logBox.textContent += line + '\n';
            logBox.scrollTop = logBox.scrollHeight;
        };
        var buttons = mask.querySelectorAll('button');
        var setBusy = function (busy) {
            for (var i = 0; i < buttons.length; i++) buttons[i].disabled = busy;
        };

        var refreshStatus = async function () {
            try {
                var st = await getStatus();
                statusBox.innerHTML = [
                    '仓库：<b>' + st.repo + '</b>（' + st.branch + ' / ' + st.path + '）',
                    'Token：<b>' + (st.configured ? '已配置' : '未配置') + '</b>',
                    '本地内容：<b>' + st.localCount + '</b> 条（<b>' + st.categoryCount + '</b> 个分类）',
                    '线上版本时间：<b>' + formatTime(st.remoteUpdatedAt) + '</b>',
                    '上次发布时间：<b>' + formatTime(st.publishedAt) + '</b>',
                    '本地改动：<b>' + (st.hasUnpublished ? '有未发布的改动' : '已与线上一致') + '</b>',
                    (st.lastError ? '<span style="color:#e74c3c;">最近同步失败：' + st.lastError + '</span>' : ''),
                    (st.lastSource ? '最近成功来源：' + st.lastSource : '')
                ].filter(Boolean).join('<br>');
            } catch (e) {
                statusBox.textContent = '读取状态失败：' + e.message;
            }
        };
        refreshStatus();

        var readForm = function () {
            setConfig({
                repo: mask.querySelector('#kbsync-repo').value.trim() || DEFAULTS.repo,
                branch: mask.querySelector('#kbsync-branch').value.trim() || DEFAULTS.branch,
                path: mask.querySelector('#kbsync-path').value.trim() || DEFAULTS.path,
                token: mask.querySelector('#kbsync-token').value.trim()
            });
            return getConfig();
        };

        mask.querySelector('#kbsync-close').onclick = function () { mask.remove(); };
        mask.onclick = function (e) { if (e.target === mask) mask.remove(); };

        mask.querySelector('#kbsync-save').onclick = function () {
            readForm();
            writeLog('配置已保存到本机');
            refreshStatus();
            toast('配置已保存', 'success');
        };

        mask.querySelector('#kbsync-clear').onclick = function () {
            try { localStorage.removeItem(LS.token); } catch (e) {}
            mask.querySelector('#kbsync-token').value = '';
            writeLog('Token 已清除');
            refreshStatus();
        };

        mask.querySelector('#kbsync-check').onclick = async function () {
            setBusy(true);
            writeLog('正在检测线上数据…');
            try {
                var remoteAt = 0;
                var sourceLabel = '';
                var videoCount = null;
                var probe = await probeRemoteVersion(readForm(), { timeout: 8000 });
                if (probe && probe.updatedAt) {
                    remoteAt = probe.updatedAt;
                    sourceLabel = '轻量探针';
                } else {
                    var fetched = await fetchRemote(readForm(), { timeout: 45000 });
                    remoteAt = Number(fetched.payload.updatedAt) || 0;
                    sourceLabel = fetched.source.label;
                    videoCount = (fetched.payload.videos || []).length;
                }
                var appliedAt = Number(lsGet(LS.appliedAt, '0')) || 0;
                writeLog('线上版本：' + formatTime(remoteAt) +
                    (videoCount !== null ? ('（' + videoCount + ' 条）') : '') + '，来源：' + sourceLabel);
                writeLog('本地已应用版本：' + formatTime(appliedAt));
                writeLog(remoteAt > appliedAt ? '线上比本地新，刷新页面即可自动同步' : '本地已是最新');
                refreshStatus();
            } catch (e) {
                writeLog('检测失败：' + e.message);
            }
            setBusy(false);
        };

        mask.querySelector('#kbsync-pull').onclick = async function () {
            if (!confirm('将用线上数据覆盖本机内容（点赞与用户关键词会保留）。确定继续？')) return;
            setBusy(true);
            writeLog('正在从线上拉取…');
            try {
                var r = await pullFromRemote({ allowEmpty: false });
                writeLog('拉取完成：' + r.stats.videos + ' 条内容 / ' + r.stats.categories + ' 个分类 / ' +
                    r.stats.edges + ' 条关系 / ' + r.stats.graphKeys + ' 组图谱数据（来源：' + r.source.label + '）');
                toast('已从线上拉取 ' + r.stats.videos + ' 条内容', 'success');
                refreshStatus();
                setTimeout(function () { location.reload(); }, 1200);
            } catch (e) {
                writeLog('拉取失败：' + e.message);
                toast('拉取失败：' + e.message, 'error');
            }
            setBusy(false);
        };

        mask.querySelector('#kbsync-publish').onclick = async function () {
            var c = readForm();
            if (!c.token) { toast('请先填写 GitHub Token', 'error'); writeLog('未填写 Token，无法发布'); return; }
            var st0 = await getStatus();
            if (!confirm('将把本机 ' + st0.localCount + ' 条内容发布到线上（会自动并入线上已有的其他内容，不会覆盖掉），确定继续？')) return;
            setBusy(true);
            writeLog('正在发布…');
            try {
                var r = await publish({});
                writeLog('发布成功：' + r.videos + ' 条内容 / ' + r.categories + ' 个分类 / ' +
                    r.edges + ' 条关系 / ' + r.graphKeys + ' 组图谱，体积 ' + r.sizeKB + ' KB');
                if (r.merged && (r.merged.videos || r.merged.edges || r.merged.categories || r.merged.graph)) {
                    writeLog('已保住线上其他设备加的内容：' + r.merged.videos + ' 条内容 / ' + r.merged.edges +
                        ' 条关系 / ' + r.merged.categories + ' 个分类 / ' + r.merged.graph + ' 组图谱');
                }
                if (r.coverAudit) {
                    if (r.coverAudit.missing > 0) {
                        writeLog('⚠ 封面缺 ' + r.coverAudit.missing + ' 个文件（共引用 ' + r.coverAudit.unique +
                            ' 个），访客会看到破图 → 需要补传 covers 目录');
                    } else if (r.coverAudit.missing === 0) {
                        writeLog('封面自检：' + r.coverAudit.unique + ' 个 covers/ 文件全部存在');
                    } else {
                        writeLog('封面自检失败（' + (r.coverAudit.error || '未知错误') + '），不影响数据发布');
                    }
                }
                if (r.strippedCovers) writeLog('注意：体积过大，已剔除 ' + r.strippedCovers + ' 个 base64 封面');
                writeLog('jsDelivr 缓存刷新：' + (r.purged ? '成功' : '未执行（不影响 Pages 与 raw 源）'));
                toast('发布成功：' + r.videos + ' 条内容已上线', 'success');
                refreshStatus();
            } catch (e) {
                writeLog('发布失败：' + e.message);
                toast('发布失败：' + e.message, 'error');
            }
            setBusy(false);
        };

        // ---- 维护模式开关（只有开发者模式能看到这个按钮） ----
        var maintBtn = mask.querySelector('#kbsync-maint');
        var refreshMaintBtn = function () {
            var on = false;
            try { on = JSON.parse(localStorage.getItem('kbMaintenance') || '{}').enabled === true; } catch (e) {}
            maintBtn.textContent = on ? '关闭维护模式（当前：已开启）' : '开启维护模式';
            maintBtn.style.background = on ? '#dc2626' : '';
            maintBtn.style.color = on ? '#fff' : '';
        };
        refreshMaintBtn();
        maintBtn.onclick = async function () {
            var c = readForm();
            if (!c.token) { toast('请先填写 GitHub Token', 'error'); writeLog('未填写 Token，无法切换维护模式'); return; }
            var on = false;
            try { on = JSON.parse(localStorage.getItem('kbMaintenance') || '{}').enabled === true; } catch (e) {}
            if (!on && !confirm('开启后，所有普通访客打开本站只会看到维护提示（你自己在开发者模式下不受影响）。确定开启？')) return;
            setBusy(true);
            writeLog(on ? '正在关闭维护模式…' : '正在开启维护模式…');
            try {
                var m = await setMaintenance(!on);
                writeLog((m.enabled ? '维护模式已开启' : '维护模式已关闭') + '（' + formatTime(m.updatedAt) + '）');
                toast(m.enabled ? '维护模式已开启' : '维护模式已关闭', 'success');
                refreshMaintBtn();
            } catch (e) {
                writeLog('维护模式切换失败：' + e.message);
                toast('切换失败：' + e.message, 'error');
            }
            setBusy(false);
        };
    }

    /**
     * 页面上「开启维护模式」复选框（只在开发者模式下渲染出来，游客看不到）。
     * 状态以仓库里的 maintenance.json 为准，本地缓存只做首屏判断。
     */
    function bindMaintenanceToggle() {
        var cb = document.getElementById('maintenance-mode-toggle');
        if (!cb || cb._kbsyncBound) return;
        cb._kbsyncBound = true;
        var hint = document.getElementById('maintenance-status-hint');
        var setHint = function (text) { if (hint) hint.textContent = text; };
        var label = function (on) {
            return on ? '当前：维护模式已开启（普通访客只看到维护提示）' : '当前：正常开放';
        };

        try { cb.checked = JSON.parse(localStorage.getItem('kbMaintenance') || '{}').enabled === true; } catch (e) {}
        setHint(label(cb.checked));

        getMaintenance().then(function (m) {
            cb.checked = !!m.enabled;
            setHint(label(!!m.enabled));
        }).catch(function () { /* 读不到就沿用缓存 */ });

        cb.addEventListener('change', async function () {
            var on = cb.checked;
            if (on && !confirm('开启后，所有普通访客打开本站只会看到维护提示（你自己在开发者模式下不受影响）。确定开启？')) {
                cb.checked = false;
                return;
            }
            if (!on && !confirm('关闭维护模式，网站立即对所有人开放。确定？')) {
                cb.checked = true;
                return;
            }
            cb.disabled = true;
            setHint('正在切换维护模式…');
            try {
                var m = await setMaintenance(on);
                setHint(label(m.enabled));
                toast(m.enabled ? '维护模式已开启' : '维护模式已关闭', 'success');
            } catch (e) {
                cb.checked = !on;
                setHint('切换失败：' + e.message);
                toast('切换失败：' + e.message, 'error');
            }
            cb.disabled = false;
        });
    }

    function injectAdminButton() {
        if (!isDeveloper()) return;
        if (document.getElementById('cloud-sync-btn')) return;
        var host = document.querySelector('.actions-section');
        if (!host) return;
        var btn = document.createElement('button');
        btn.id = 'cloud-sync-btn';
        btn.className = 'btn btn-secondary';
        btn.textContent = '云同步';
        btn.onclick = openPanel;
        host.appendChild(btn);
    }

    // ---------- 页面装配 ----------

    async function init(opts) {
        opts = opts || {};
        injectAdminButton();
        bindMaintenanceToggle();
        if (opts.autoSync === false) return null;

        // 本地空库（新设备 / 新浏览器）先给提示，避免用户以为网站坏了
        var localCount = 0;
        try {
            await ensureDB();
            var localAll = await videoDB.getAllVideos();
            localCount = localAll.length;
        } catch (e) {}
        if (localCount === 0) {
            toast('正在从线上同步内容，首次打开需要几秒…', 'info', 15000);
        }

        var result = await syncOnStartup({ timeout: opts.timeout || 45000 });

        if (result.applied && result.stats) {
            var msg = '已同步线上内容：' + result.stats.videos + ' 条（更新于 ' + formatTime(result.stats.updatedAt) + '）';
            toast(msg, 'success', 5000);
            try {
                if (typeof coreService !== 'undefined' && coreService) {
                    await coreService.refreshVideoCache();
                    await coreService.updateSearchIndex();
                }
                if (typeof uiManager !== 'undefined' && uiManager && typeof uiManager.renderCurrentView === 'function') {
                    await uiManager.renderCurrentView();
                }
            } catch (e) { warn('刷新界面失败', e); }
        } else if (result.reason === 'local-unpublished') {
            toast('本地有未发布的改动，已跳过自动同步。请到「云同步」发布后再拉取线上数据。', 'info', 6000);
        } else if (result.error && !result.skipped) {
            // 拉取失败时静默处理，不影响离线使用；但空库用户必须知道为什么没内容
            log('本次未同步：' + result.reason);
            if (localCount === 0) {
                toast('从线上同步内容失败：' + result.reason + '\n可稍后刷新页面重试。', 'error', 8000);
            }
        }
        return result;
    }

    /**
     * 子页面（生长线 / 关系图谱）用的轻量版：有更新就应用并重载一次
     */
    async function initLite() {
        var result = await syncOnStartup({ timeout: 45000 });
        if (result.applied && result.stats) {
            var flag = 'kbSyncReloadedAt';
            var last = lsGet(flag, '0');
            if (String(result.stats.updatedAt) !== last) {
                lsSet(flag, result.stats.updatedAt);
                try { sessionStorage.setItem('kbSyncReloadedAt', String(result.stats.updatedAt)); } catch (e) {}
                toast('已同步线上内容，正在刷新…', 'success', 3000);
                setTimeout(function () { location.reload(); }, 800);
                return result;
            }
        }
        return result;
    }

    global.KBCloudSync = {
        init: init,
        initLite: initLite,
        syncOnStartup: syncOnStartup,
        publish: publish,
        pull: pullFromRemote,
        applyPayload: applyPayload,
        fetchRemote: fetchRemote,
        buildPayload: buildPayload,
        getStatus: getStatus,
        fingerprint: fingerprint,
        getConfig: getConfig,
        setConfig: setConfig,
        setMaintenance: setMaintenance,
        getMaintenance: getMaintenance,
        openPanel: openPanel,
        toast: toast,
        formatTime: formatTime
    };

    log('模块已加载');
})(window);
