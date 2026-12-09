// 应用入口文件 - 初始化和启动应用

class LearningPlatformApp {
    constructor() {
        this.isInitialized = false;
        this.bilibiliCrawler = null;
    }

    /**
     * 初始化应用
     */
    async init() {
        try {
            console.log('正在初始化学习平台...');

            // 启动看门狗：初始化若 12 秒仍未完成（例如未来有人在关键路径加入 await 网络），
            // 强制隐藏加载遮罩并给出提示，保证用户永远能看到本地数据而不是白屏
            this._bootWatchdog = setTimeout(function () {
                if (!window.__learningPlatformApp || !window.__learningPlatformApp.isInitialized) {
                    console.error('[看门狗] 启动超时，强制隐藏加载遮罩。请检查初始化关键路径是否被网络请求阻塞。');
                    try {
                        document.getElementById('loading-indicator')?.classList.add('hidden');
                    } catch (e) {}
                }
            }, 12000);

            // 显示加载状态
            this.showLoading();

            // 初始化所有服务
            console.log('初始化数据库...');
            await initVideoDB();
            
            console.log('初始化核心服务...');
            initCoreService();

            // 先把 localStorage 里的旧数据搬进 IndexedDB，避免旧副本覆盖即将同步下来的线上数据
            try {
                await migrateLocalStorageToIndexedDB();
            } catch (e) {
                console.warn('数据迁移失败（不影响启动）:', e);
            }

            console.log('初始化UI管理器...');
            initUIManager();

            // 初始化核心服务
            await coreService.initialize();

            // 初始化UI管理器
            await uiManager.initialize();

            console.log('初始化B站爬虫...');
            // 爬虫/悬浮窗/云同步均改为「空闲预载 + 后台执行」（加载矩阵 D1 档），不阻塞首屏
            this._initCrawlerIdle();
            this.initFloatCrawlerWhenNeeded();
            this._initCloudSyncIdle();

            // 添加CSS样式（用于Toast消息）
            this.addToastStyles();

            // 隐藏加载状态
            this.hideLoading();

            this.isInitialized = true;
            if (this._bootWatchdog) { clearTimeout(this._bootWatchdog); this._bootWatchdog = null; }
            console.log('学习平台初始化完成');

            this.exportMethods();

            // 显示欢迎消息
            this.showWelcomeMessage();

        } catch (error) {
            console.error('应用初始化失败:', error);
            this.showError('应用初始化失败，请刷新页面重试');
        }
    }

    initFloatCrawler() {
        if (typeof FloatCrawler === 'undefined') {
            return;
        }

        this.floatCrawler = new FloatCrawler(uiManager, this.bilibiliCrawler, coreService);
        window.__floatCrawler = this.floatCrawler;

        const bookmarkletUrlInput = document.getElementById('kb-bookmarklet-url');
        if (bookmarkletUrlInput && !bookmarkletUrlInput.value) {
            bookmarkletUrlInput.value = location.href.split('#')[0].split('?')[0];
        }

        const loadInjectCode = async () => {
            const response = await fetch('bilibili-inject.js');
            if (!response.ok) {
                throw new Error('无法加载 bilibili-inject.js');
            }
            return response.text();
        };
        const copyText = async (text, successMsg) => {
            try {
                await navigator.clipboard.writeText(text);
                uiManager.showSuccess(successMsg);
            } catch (_) {
                prompt('请手动复制以下内容：', text);
            }
        };

        document.getElementById('copy-bookmarklet-btn')?.addEventListener('click', async () => {
            try {
                const kbUrl = bookmarkletUrlInput?.value.trim() || location.href.split('#')[0];
                const injectCode = await loadInjectCode();
                const encoded = btoa(unescape(encodeURIComponent(injectCode)));
                const code = `javascript:(function(){try{var k='${kbUrl.replace(/'/g, "\\'")}';localStorage.setItem('kbImportTarget',k);localStorage.setItem('kbFloatEnabled','true');if(window.__KBBiliFloat){window.__KBBiliFloat.enable(k);return;}var s=document.createElement('script');s.textContent=decodeURIComponent(escape(atob('${encoded}')));document.documentElement.appendChild(s);window.__KBBiliFloat.enable(k);}catch(e){alert('激活失败:'+e.message);}})();`;
                await copyText(code, 'B站激活书签已复制。在 B 站页面点击该书签即可显示悬浮窗。');
            } catch (error) {
                console.error(error);
                const kbUrl = bookmarkletUrlInput?.value.trim() || location.href.split('#')[0];
                const code = FloatCrawler.generateBookmarklet(kbUrl);
                await copyText(code, '已复制备用书签（需 http 部署知识库才能自动加载脚本）');
            }
        });

        document.getElementById('copy-userscript-btn')?.addEventListener('click', async () => {
            try {
                const kbUrl = bookmarkletUrlInput?.value.trim() || location.href.split('#')[0];
                const injectCode = await loadInjectCode();
                const userscript = FloatCrawler.generateUserscript(kbUrl, injectCode);
                await copyText(userscript, '油猴脚本已复制。请粘贴到 Tampermonkey 新建脚本中并保存，然后刷新 B 站页面。');
            } catch (error) {
                console.error(error);
                uiManager.showError('复制油猴脚本失败，请确认 bilibili-inject.js 存在');
            }
        });

        this.floatCrawler.updateVisibility();
        this.floatCrawler.loadPendingImport();
    }

    /**
     * 动态加载脚本（加载矩阵 D1/D2 档：空闲预载与面板级懒加载的基础设施）
     */
    _loadScript(src) {
        return new Promise(function (resolve, reject) {
            var s = document.createElement('script');
            // 动态加载也带版本号，避免浏览器缓存旧脚本造成新旧混用
            s.src = src + (src.indexOf('?') >= 0 ? '&' : '?') + 'v=20261209c';
            s.onload = function () { resolve(); };
            s.onerror = function () { reject(new Error('脚本加载失败: ' + src)); };
            document.head.appendChild(s);
        });
    }

    /**
     * 空闲预载：页面 load 后 1 秒或浏览器空闲时执行（先到者），不占用首屏关键路径。
     * 与二创网站 load-matrix 的「D2 空闲预载」策略一致。
     */
    _idlePreload(fn) {
        var done = false;
        var run = function () {
            if (done) return;
            done = true;
            try { fn(); } catch (e) { console.warn('[空闲预载] 执行失败:', e); }
        };
        try {
            if (window.requestIdleCallback) window.requestIdleCallback(run, { timeout: 5000 });
        } catch (e) { /* 忽略 */ }
        if (document.readyState === 'complete') {
            setTimeout(run, 1000);
        } else {
            window.addEventListener('load', function () { setTimeout(run, 1000); });
        }
        setTimeout(run, 8000);   // 绝对兜底：任何情况下 8 秒内必定执行
    }

    /** B站爬虫：空闲预载脚本并初始化（自动爬取与文章链接迁移均为后台任务） */
    _initCrawlerIdle() {
        var self = this;
        this._idlePreload(async function () {
            try {
                if (typeof BilibiliCrawler === 'undefined') {
                    await self._loadScript('bilibili-crawler.js');
                }
                // 脚本加载成功但没定义类（例如被缓存/网络返回了错误页面）时不要抛错，
                // 否则会中断整个启动流程，页面看起来像「初始化失败」
                if (typeof BilibiliCrawler === 'undefined') {
                    console.warn('[空闲预载] bilibili-crawler.js 未定义 BilibiliCrawler，跳过爬虫初始化（不影响浏览）');
                    return;
                }
                self.bilibiliCrawler = new BilibiliCrawler();
                await self.bilibiliCrawler.init(coreService);
                if (uiManager && typeof uiManager.updateApiCrawlStatus === 'function') {
                    uiManager.updateApiCrawlStatus();
                }
                console.log('[空闲预载] B站爬虫已就绪');
            } catch (e) {
                console.warn('[空闲预载] 爬虫初始化失败（不影响浏览）:', e);
            }
        });
    }

    /** 云同步：空闲预载脚本后后台执行（拉取成功会自动刷新视图） */
    _initCloudSyncIdle() {
        var self = this;
        this._idlePreload(async function () {
            try {
                if (!window.KBCloudSync) {
                    await self._loadScript('sync.js');
                }
                self.syncResult = window.KBCloudSync.init({ timeout: 45000 }).catch(function (e) {
                    console.warn('云同步未生效（不影响使用）:', e);
                });
            } catch (e) {
                console.warn('[空闲预载] 云同步初始化失败:', e);
            }
        });
    }

    /** B站悬浮窗：仅开发者模式按需加载（游客零开销） */
    initFloatCrawlerWhenNeeded() {
        var self = this;
        var isDev = false;
        try { isDev = localStorage.getItem('developerMode') === 'true'; } catch (e) {}
        if (!isDev) return;
        this._idlePreload(async function () {
            try {
                if (typeof FloatCrawler === 'undefined') {
                    await self._loadScript('float-crawler.js');
                }
                self.initFloatCrawler();
                console.log('[空闲预载] 悬浮窗已就绪');
            } catch (e) {
                console.warn('[空闲预载] 悬浮窗初始化失败:', e);
            }
        });
    }

    /**
     * 显示加载状态
     */
    showLoading() {
        const loadingEl = document.getElementById('loading-indicator');
        if (loadingEl) {
            loadingEl.classList.remove('hidden');
        }
    }

    /**
     * 隐藏加载状态
     */
    hideLoading() {
        const loadingEl = document.getElementById('loading-indicator');
        if (loadingEl) {
            loadingEl.classList.add('hidden');
        }
    }

    /**
     * 显示欢迎消息
     */
    showWelcomeMessage() {
        // 检查是否是第一次访问
        const hasVisited = localStorage.getItem('hasVisited');
        
        if (!hasVisited) {
            setTimeout(() => {
                uiManager.showSuccess('欢迎使用AI助手个人知识库！开始添加你的第一个视频吧。');
                localStorage.setItem('hasVisited', 'true');
            }, 1000);
        }
    }

    /**
     * 添加Toast样式
     */
    addToastStyles() {
        const style = document.createElement('style');
        style.textContent = `
            .toast {
                position: fixed;
                top: 20px;
                right: 20px;
                padding: 12px 20px;
                border-radius: 8px;
                color: white;
                font-weight: 500;
                z-index: 10000;
                transform: translateX(100%);
                opacity: 0;
                transition: all 0.3s ease;
                max-width: 300px;
                word-wrap: break-word;
            }

            .toast.show {
                transform: translateX(0);
                opacity: 1;
            }

            .toast-success {
                background-color: #10b981;
            }

            .toast-error {
                background-color: #ef4444;
            }

            .toast-info {
                background-color: #3b82f6;
            }

            .empty-state {
                text-align: center;
                padding: 60px 20px;
                color: #64748b;
            }

            .empty-icon {
                font-size: 48px;
                margin-bottom: 16px;
            }

            .empty-state h3 {
                margin-bottom: 8px;
                color: #374151;
            }

            .no-cover {
                background-color: #e5e7eb;
                display: flex;
                align-items: center;
                justify-content: center;
                color: #6b7280;
                font-size: 14px;
            }

            @media (max-width: 768px) {
                .toast {
                    left: 20px;
                    right: 20px;
                    transform: translateY(-100%);
                }

                .toast.show {
                    transform: translateY(0);
                }
            }
        `;
        document.head.appendChild(style);
    }

    /**
     * 显示错误消息
     */
    showError(message) {
        const errorEl = document.createElement('div');
        errorEl.className = 'error-message';
        errorEl.innerHTML = `
            <div style="padding: 20px; background: #fee2e2; border: 1px solid #fecaca; border-radius: 8px; margin: 20px;">
                <h3 style="color: #dc2626; margin: 0 0 10px 0;">初始化失败</h3>
                <p style="color: #7f1d1d; margin: 0 0 15px 0;">${message}</p>
                <button onclick="window.location.reload()" style="padding: 8px 16px; background: #dc2626; color: white; border: none; border-radius: 4px; cursor: pointer;">
                    刷新页面
                </button>
            </div>
        `;
        
        document.body.innerHTML = '';
        document.body.appendChild(errorEl);
    }

    /**
     * 导出应用方法供全局使用
     */
    exportMethods() {
        const app = this;
        window.LearningPlatform = {
            version: '2026.1.0',
            core: coreService,
            ui: uiManager,
            db: videoDB,
            get bilibiliCrawler() {
                return app.bilibiliCrawler;
            }
        };
        window.__learningPlatformApp = app;
    }

    /**
     * 性能监控
     */
    setupPerformanceMonitoring() {
        if (!coreService || typeof coreService.performSearch !== 'function') {
            return;
        }

        const originalPerformSearch = coreService.performSearch;
        coreService.performSearch = async function(...args) {
            const startTime = performance.now();
            const result = await originalPerformSearch.apply(this, args);
            const endTime = performance.now();

            console.log(`搜索耗时: ${(endTime - startTime).toFixed(2)}ms`);
            return result;
        };

        if (!uiManager || typeof uiManager.renderContent !== 'function') {
            return;
        }

        const originalRenderContent = uiManager.renderContent;
        uiManager.renderContent = function(...args) {
            const startTime = performance.now();
            originalRenderContent.apply(this, args);
            const endTime = performance.now();

            console.log(`渲染耗时: ${(endTime - startTime).toFixed(2)}ms`);
        };
    }

    /**
     * 错误处理
     */
    setupErrorHandling() {
        window.addEventListener('error', (event) => {
            console.error('全局错误:', event.error);
        });

        window.addEventListener('unhandledrejection', (event) => {
            console.error('未处理的Promise拒绝:', event.reason);
        });
    }
}

// 应用启动
document.addEventListener('DOMContentLoaded', async () => {
    try {
        // FlexSearch 用于增强搜索，加载失败时降级为简单搜索，不再阻断整个应用启动
        if (typeof FlexSearch === 'undefined') {
            console.warn('FlexSearch 未加载，搜索降级为简单匹配（不影响浏览与云同步）');
        }

        // 创建并启动应用
        const app = new LearningPlatformApp();
        window.__learningPlatformApp = app;

        app.setupErrorHandling();
        app.exportMethods();

        await app.init();
        app.setupPerformanceMonitoring();

    } catch (error) {
        console.error('应用启动失败:', error);
        
        // 显示错误界面
        const errorEl = document.createElement('div');
        errorEl.innerHTML = `
            <div style="padding: 40px; text-align: center; font-family: sans-serif;">
                <h1 style="color: #ef4444;">应用启动失败</h1>
                <p style="color: #64748b; margin-bottom: 20px;">${error.message}</p>
                <button onclick="window.location.reload()" style="padding: 10px 20px; background: #3b82f6; color: white; border: none; border-radius: 6px; cursor: pointer;">
                    重新加载
                </button>
            </div>
        `;
        document.body.innerHTML = '';
        document.body.appendChild(errorEl);
    }
});

// 导出供测试使用
if (typeof module !== 'undefined' && module.exports) {
    module.exports = { LearningPlatformApp };
}