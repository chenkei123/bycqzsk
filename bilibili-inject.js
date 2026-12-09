// 在 bilibili.com 页面注入爬取悬浮窗（独立脚本，不依赖知识库页面）

(function () {
    if (window.__KBBiliFloat) {
        window.__KBBiliFloat.mount();
        return;
    }

    const STORAGE = {
        enabled: 'kbFloatEnabled',
        kbUrl: 'kbImportTarget',
        dev: 'kbDevMode'
    };

    function escapeHtml(text) {
        if (!text) return '';
        return String(text)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function normalizeUrl(url) {
        if (!url) return '';
        if (url.startsWith('//')) return 'https:' + url;
        return url.replace(/^http:\/\//i, 'https://');
    }

    function decodeHtml(text) {
        if (!text) return '';
        const el = document.createElement('textarea');
        el.innerHTML = text;
        return el.value;
    }

    function cleanTitle(text) {
        if (!text) return '';
        return decodeHtml(text)
            .replace(/<[^>]+>/g, '')
            .replace(/\s+/g, ' ')
            .trim();
    }

    function extractValidCover(img) {
        if (!img) return '';
        // 尝试多种属性获取图片地址
        var cover = img.getAttribute('data-src')
            || img.getAttribute('data-lazy-src')
            || img.getAttribute('lazy-src')
            || img.getAttribute('srcset')
            || img.src
            || '';
        
        // 处理 srcset（取第一个 URL）
        if (cover && cover.indexOf(' ') > 0) {
            cover = cover.split(' ')[0];
        }
        
        // 过滤掉 data URI 占位图（懒加载placeholder）
        if (cover && cover.indexOf('data:image') === 0) {
            cover = img.getAttribute('data-src')
                || img.getAttribute('data-lazy-src')
                || img.getAttribute('lazy-src')
                || '';
        }
        
        // 确保 URL 以 https:// 开头
        if (cover && cover.startsWith('//')) {
            cover = 'https:' + cover;
        }
        
        return cover;
    }

    function parseJsonBlobs(callback) {
        document.querySelectorAll('script').forEach(function (script) {
            // 1. __INITIAL_STATE__（内联JS赋值）
            var text = script.textContent || '';
            if (text.includes('__INITIAL_STATE__')) {
                var match = text.match(/window\.__INITIAL_STATE__\s*=\s*(\{[\s\S]*?\})\s*;/);
                if (match) {
                    try { callback(JSON.parse(match[1])); } catch (_) { /* ignore */ }
                }
            }

            // 2. __RENDER_DATA__（B站空间页常用，内容可能被URL编码）
            if (script.id === '__RENDER_DATA__') {
                var raw = script.textContent || '';
                try {
                    // 先尝试直接解析
                    callback(JSON.parse(raw));
                } catch (_) {
                    // 失败则尝试URL解码后再解析
                    try {
                        var decoded = decodeURIComponent(raw);
                        callback(JSON.parse(decoded));
                    } catch (e) { /* ignore */ }
                }
            }

            // 3. __NEXT_DATA__（部分B站页面使用）
            if (script.id === '__NEXT_DATA__' || (script.type === 'application/json' && text.includes('__NEXT_DATA__'))) {
                try { callback(JSON.parse(text)); } catch (_) { /* ignore */ }
            }
            
            // 4. 尝试解析所有 application/json 类型的脚本（可能包含视频数据）
            if (script.type === 'application/json' && script.id !== '__RENDER_DATA__' && script.id !== '__NEXT_DATA__') {
                try { 
                    var jsonData = JSON.parse(text);
                    // 检查是否包含视频相关数据
                    if (text.includes('bvid') || text.includes('BV') || text.includes('video')) {
                        callback(jsonData);
                    }
                } catch (_) { /* ignore */ }
            }
            
            // 5. 查找内联 JSON 赋值（如 window.__PLAYINFO__ 等）
            var inlineMatches = text.match(/window\.__\w+__\s*=\s*(\{[\s\S]*?\});/g);
            if (inlineMatches) {
                inlineMatches.forEach(function(m) {
                    try {
                        var jsonMatch = m.match(/window\.__\w+__\s*=\s*(\{[\s\S]*?\});/);
                        if (jsonMatch) {
                            callback(JSON.parse(jsonMatch[1]));
                        }
                    } catch (_) { /* ignore */ }
                });
            }
        });
    }

    function getKbUrl() {
        return localStorage.getItem(STORAGE.kbUrl) || '';
    }

    function setKbUrl(url) {
        if (url) {
            localStorage.setItem(STORAGE.kbUrl, url);
        }
    }

    function isEnabled() {
        return localStorage.getItem(STORAGE.enabled) === 'true';
    }

    function crawlVideosFromDom() {
        const map = new Map();

        function add(bvid, title, cover) {
            if (!bvid) return;
            const url = 'https://www.bilibili.com/video/' + bvid;
            if (map.has(url)) return;
            const cleanT = cleanTitle(title);
            // 过滤掉纯数字或时长格式的标题
            if (cleanT && /^\d+[:：]\d+$/.test(cleanT)) {
                cleanT = '';
            }
            map.set(url, {
                type: 'video',
                title: cleanT || '未命名视频',
                url,
                cover: normalizeUrl(cover || ''),
                desc: cleanT,
                selected: true,
                categoryName: ''
            });
        }

        // 从页面内嵌JSON数据中提取视频（最可靠的方式）
        parseJsonBlobs(function (blob) {
            walkVideoJson(blob, add);
        });

        // 从DOM链接中补充提取视频
        // 优先从 B 站空间页的视频卡片中提取
        document.querySelectorAll('.bili-video-card, [class*="video-card"], [class*="VideoCard"]').forEach((card) => {
            // 查找卡片内的视频链接
            const anchor = card.querySelector('a[href*="/video/BV"]');
            if (!anchor) return;
            
            const href = anchor.href || anchor.getAttribute('href') || '';
            const match = href.match(/BV[\w]+/);
            if (!match) return;

            let title = '';
            let cover = '';
            
            // 方法1: 从锚点本身的 title 属性（最可靠）
            title = anchor.getAttribute('title') || '';
            
            // 方法2: 查找卡片内的标题元素（B站空间页特定结构）
            if (!title) {
                // B站空间页视频标题通常在 .bili-video-card__info--tit 或类似元素中
                const titleEl = card.querySelector('.bili-video-card__info--tit, [class*="info-title"], [class*="video-title"], .title');
                if (titleEl) {
                    // 获取直接的文本内容，排除子元素
                    const directText = Array.from(titleEl.childNodes)
                        .filter(node => node.nodeType === Node.TEXT_NODE)
                        .map(node => node.textContent)
                        .join('')
                        .trim();
                    title = directText || titleEl.textContent.trim();
                }
            }
            
            // 方法3: 从图片的 alt 属性获取
            if (!title) {
                const img = card.querySelector('img');
                if (img) {
                    title = img.getAttribute('alt') || '';
                }
            }
            
            // 方法4: 从 data-title 属性
            if (!title) {
                title = anchor.getAttribute('data-title') || '';
            }

            // 获取封面
            const img = card.querySelector('img');
            if (img) {
                cover = extractValidCover(img);
            }

            add(match[0], title, cover);
        });

        // 补充：从其他视频链接中提取（如果上面的方法没有获取到）
        document.querySelectorAll('a[href*="/video/BV"]').forEach((anchor) => {
            const href = anchor.href || anchor.getAttribute('href') || '';
            const match = href.match(/BV[\w]+/);
            if (!match) return;
            
            const url = 'https://www.bilibili.com/video/' + match[0];
            // 如果已经通过卡片提取过，跳过
            if (map.has(url)) return;

            let title = '';
            let cover = '';
            
            // 从锚点属性获取
            title = anchor.getAttribute('title') || anchor.getAttribute('aria-label') || '';
            
            // 从父元素查找
            if (!title) {
                const parent = anchor.closest('.item, .list-item, .video-item, [class*="card"]');
                if (parent) {
                    const titleEl = parent.querySelector('h3, .title, [class*="title"]');
                    if (titleEl) {
                        title = titleEl.textContent.trim();
                    }
                }
            }
            
            // 获取封面
            const img = anchor.querySelector('img');
            if (img) {
                cover = extractValidCover(img);
            }

            add(match[0], title, cover);
        });

        return Array.from(map.values());
    }

    function walkVideoJson(node, add, depth = 0) {
        if (!node || depth > 14) return;

        if (Array.isArray(node)) {
            node.forEach((item) => walkVideoJson(item, add, depth + 1));
            return;
        }

        if (typeof node === 'object') {
            // 查找 bvid 或 bv_id
            const bvid = node.bvid || node.bv_id || node.BV;
            // 查找标题（尝试多种可能的字段名）
            const title = node.title || node.name || node.desc || node.description || 
                         node.content || node.vtitle || node.video_title || node.t;
            // 查找封面（尝试多种可能的字段名）
            const cover = node.pic || node.cover || node.cover_url || node.img || 
                         node.thumbnail || node.image || node.poster;
            
            if (bvid && title) {
                add(bvid, title, cover || '');
            }
            Object.values(node).forEach((value) => walkVideoJson(value, add, depth + 1));
        }
    }

    function walkArticleJson(node, add, depth = 0) {
        if (!node || depth > 14) return;

        if (Array.isArray(node)) {
            node.forEach((item) => walkArticleJson(item, add, depth + 1));
            return;
        }

        if (typeof node === 'object') {
            if (node.opus_id && (node.content || node.title)) {
                var cover = '';
                if (node.cover) {
                    cover = typeof node.cover === 'string' ? node.cover : (node.cover.url || '');
                }
                var jumpUrl = node.jump_url || '';
                add(String(node.opus_id), node.content || node.title, cover, jumpUrl);
            }
            Object.values(node).forEach((value) => walkArticleJson(value, add, depth + 1));
        }
    }

    function crawlArticlesFromDom() {
        const map = new Map();

        function add(opusId, title, cover, jumpUrl) {
            if (!opusId) return;
            const url = jumpUrl
                ? normalizeUrl(jumpUrl.startsWith('//') ? 'https:' + jumpUrl : jumpUrl)
                : 'https://www.bilibili.com/opus/' + opusId;
            if (map.has(url)) return;
            const cleanT = cleanTitle(title);
            map.set(url, {
                type: 'article',
                title: cleanT || '未命名专栏',
                url,
                cover: normalizeUrl(cover || ''),
                desc: cleanT,
                selected: true,
                categoryName: ''
            });
        }

        // 从页面内嵌JSON数据中提取专栏
        parseJsonBlobs(function (blob) {
            walkArticleJson(blob, add);
        });

        // 从script标签中用正则补充提取 - 增强匹配
        document.querySelectorAll('script').forEach((script) => {
            const text = script.textContent || '';
            if (!text.includes('opus_id') && !text.includes('opus')) return;

            // 匹配 opus_id 和 content/title
            const regex = /"opus_id"\s*:\s*"?(\d+)"?[\s\S]{0,800}?(?:"content"|"title")\s*:\s*"((?:\\.|[^"\\])*)"/g;
            let match;
            while ((match = regex.exec(text)) !== null) {
                add(match[1], match[2].replace(/\\u0026/g, '&'), '');
            }
            
            // 额外匹配：从 items 数组中提取
            const itemsRegex = /"opus_id"\s*:\s*(\d+)[\s\S]{0,500}?"content"\s*:\s*"((?:\\.|[^"\\])*)"/g;
            while ((match = itemsRegex.exec(text)) !== null) {
                add(match[1], match[2].replace(/\\u0026/g, '&'), '');
            }
        });

        // 从DOM链接中补充提取专栏 - 增强选择器
        const articleSelectors = [
            'a[href*="/opus/"]',
            'a[href*="/read/cv"]',
            'a[href*="bilibili.com/opus/"]',
            'a[href*="bilibili.com/read/cv"]'
        ];
        
        document.querySelectorAll(articleSelectors.join(', ')).forEach((anchor) => {
            const href = anchor.href || anchor.getAttribute('href') || '';
            const opusMatch = href.match(/opus\/(\d+)/) || href.match(/read\/cv(\d+)/);
            if (!opusMatch) return;

            // 尝试多种方式获取标题
            let title = '';
            let cover = '';
            
            // 方法1: 从锚点属性
            title = anchor.getAttribute('title') || anchor.getAttribute('aria-label') || '';
            
            // 方法2: 查找卡片容器
            const card = anchor.closest(
                '[class*="opus"], [class*="article"], [class*="opus-card"], ' +
                '.item, .card, .opus-card, .article-card, .feed-card'
            ) || anchor;
            
            // 方法3: 从卡片内查找标题元素
            if (!title && card) {
                const titleSelectors = [
                    '[class*="title"]:not([class*="subtitle"])',
                    '[class*="opus-title"]',
                    '[class*="article-title"]',
                    '.content',
                    '.opus-card__title',
                    '.article-title',
                    'h3',
                    'h4',
                    '.title'
                ];
                for (const sel of titleSelectors) {
                    const titleEl = card.querySelector(sel);
                    if (titleEl && titleEl.textContent.trim()) {
                        title = titleEl.textContent.trim();
                        break;
                    }
                }
            }
            
            // 方法4: 从锚点文本
            if (!title) {
                title = anchor.textContent || '';
            }
            
            // 方法5: 从 data-title 属性
            if (!title) {
                title = anchor.getAttribute('data-title') || '';
            }

            // 获取封面
            cover = extractValidCover(card.querySelector('img'));
            
            // 如果没有封面，尝试从锚点内查找
            if (!cover) {
                const imgInAnchor = anchor.querySelector('img');
                if (imgInAnchor) {
                    cover = extractValidCover(imgInAnchor);
                }
            }

            const url = href.startsWith('http') ? href : 'https:' + href;
            add(opusMatch[1], title, cover, url);
        });

        return Array.from(map.values());
    }

    function injectStyles() {
        if (document.getElementById('kb-bili-float-style')) return;

        const style = document.createElement('style');
        style.id = 'kb-bili-float-style';
        style.textContent = `
#kb-bili-float-fab{position:fixed;right:24px;bottom:24px;width:56px;height:56px;border-radius:50%;border:none;background:#00a1d6;color:#fff;font-size:18px;font-weight:700;box-shadow:0 8px 24px rgba(0,161,214,.4);cursor:pointer;z-index:2147483646;display:flex;align-items:center;justify-content:center;font-family:sans-serif}
#kb-bili-float-fab:hover{transform:scale(1.05)}
#kb-bili-float-fab.active{background:#fb7299}
#kb-bili-float-panel{position:fixed;right:24px;bottom:92px;width:min(420px,calc(100vw - 32px));max-height:min(70vh,640px);background:#fff;border:1px solid #e5e7eb;border-radius:16px;box-shadow:0 16px 40px rgba(15,23,42,.2);z-index:2147483647;display:none;flex-direction:column;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
#kb-bili-float-panel.open{display:flex}
#kb-bili-float-panel *{box-sizing:border-box}
.kb-bili-hd{display:flex;align-items:center;justify-content:space-between;padding:14px 16px;border-bottom:1px solid #e5e7eb;background:#f8fafc}
.kb-bili-hd h3{margin:0;font-size:16px;color:#111}
.kb-bili-close{border:none;background:transparent;font-size:24px;cursor:pointer;color:#64748b;line-height:1}
.kb-bili-body{padding:14px 16px;overflow-y:auto}
.kb-bili-status{font-size:13px;color:#64748b;margin:0 0 12px;line-height:1.5}
.kb-bili-btns{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-bottom:10px}
.kb-bili-btn{padding:10px 12px;border:none;border-radius:8px;cursor:pointer;font-size:14px;font-weight:600}
.kb-bili-btn-video{background:#00a1d6;color:#fff}
.kb-bili-btn-article{background:#f1f5f9;color:#334155}
.kb-bili-btn-primary{background:#3b82f6;color:#fff}
.kb-bili-btn-secondary{background:#e2e8f0;color:#334155}
.kb-bili-list{display:flex;flex-direction:column;gap:10px;max-height:320px;overflow-y:auto;margin:10px 0}
.kb-bili-item{display:grid;grid-template-columns:auto 72px 1fr;gap:10px;padding:10px;border:1px solid #e5e7eb;border-radius:10px;background:#f8fafc}
.kb-bili-item img,.kb-bili-cover-ph{width:72px;height:48px;object-fit:cover;border-radius:6px;background:#e5e7eb}
.kb-bili-cover-ph{display:flex;align-items:center;justify-content:center;font-size:11px;color:#64748b}
.kb-bili-item input,.kb-bili-item select{width:100%;padding:6px 8px;border:1px solid #e5e7eb;border-radius:6px;font-size:13px;margin-bottom:4px}
.kb-bili-item a{font-size:11px;color:#64748b;word-break:break-all;text-decoration:none}
.kb-bili-actions{display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap}
.kb-bili-toolbar{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:8px}
.kb-bili-url{font-size:12px;color:#94a3b8;word-break:break-all;margin-bottom:8px}
@media(max-width:768px){#kb-bili-float-panel{right:16px;left:16px;width:auto;bottom:88px}#kb-bili-float-fab{right:16px;bottom:16px}}
        `;
        document.head.appendChild(style);
    }

    function createUI() {
        injectStyles();

        if (!document.getElementById('kb-bili-float-fab')) {
            const fab = document.createElement('button');
            fab.id = 'kb-bili-float-fab';
            fab.type = 'button';
            fab.title = '知识库爬取';
            fab.textContent = '爬';
            document.documentElement.appendChild(fab);

            const panel = document.createElement('div');
            panel.id = 'kb-bili-float-panel';
            panel.innerHTML = `
                <div class="kb-bili-hd">
                    <h3>知识库 · B站爬取</h3>
                    <button type="button" class="kb-bili-close" id="kb-bili-close">×</button>
                </div>
                <div class="kb-bili-body">
                    <div class="kb-bili-url" id="kb-bili-page-url"></div>
                    <p class="kb-bili-status" id="kb-bili-status">选择要爬取当前页面的内容类型</p>
                    <div id="kb-bili-step-menu">
                        <div class="kb-bili-btns">
                            <button type="button" class="kb-bili-btn kb-bili-btn-video" id="kb-bili-crawl-video">爬取视频</button>
                            <button type="button" class="kb-bili-btn kb-bili-btn-article" id="kb-bili-crawl-article">爬取专栏</button>
                        </div>
                    </div>
                    <div id="kb-bili-preview" style="display:none">
                        <div class="kb-bili-toolbar">
                            <button type="button" class="kb-bili-btn kb-bili-btn-secondary" id="kb-bili-select-all">全选</button>
                            <button type="button" class="kb-bili-btn kb-bili-btn-secondary" id="kb-bili-select-none">全不选</button>
                        </div>
                        <div class="kb-bili-list" id="kb-bili-list"></div>
                        <div class="kb-bili-actions">
                            <button type="button" class="kb-bili-btn kb-bili-btn-secondary" id="kb-bili-back">返回</button>
                            <button type="button" class="kb-bili-btn kb-bili-btn-primary" id="kb-bili-import">导入知识库</button>
                        </div>
                    </div>
                </div>
            `;
            document.documentElement.appendChild(panel);
        }

        bindEvents();
        updateFabVisibility();
    }

    let pendingItems = [];
    let panelOpen = false;

    function bindEvents() {
        const fab = document.getElementById('kb-bili-float-fab');
        const panel = document.getElementById('kb-bili-float-panel');

        fab.onclick = () => {
            panelOpen = !panelOpen;
            panel.classList.toggle('open', panelOpen);
            fab.classList.toggle('active', panelOpen);
            if (panelOpen) {
                showMenu();
                document.getElementById('kb-bili-page-url').textContent = '当前页面：' + location.href;
            }
        };

        document.getElementById('kb-bili-close').onclick = closePanel;
        document.getElementById('kb-bili-crawl-video').onclick = () => startCrawl('video');
        document.getElementById('kb-bili-crawl-article').onclick = () => startCrawl('article');
        document.getElementById('kb-bili-select-all').onclick = () => setAllSelected(true);
        document.getElementById('kb-bili-select-none').onclick = () => setAllSelected(false);
        document.getElementById('kb-bili-back').onclick = showMenu;
        document.getElementById('kb-bili-import').onclick = confirmImport;
    }

    function closePanel() {
        panelOpen = false;
        document.getElementById('kb-bili-float-panel')?.classList.remove('open');
        document.getElementById('kb-bili-float-fab')?.classList.remove('active');
    }

    function setStatus(text) {
        const el = document.getElementById('kb-bili-status');
        if (el) el.textContent = text;
    }

    function showMenu() {
        document.getElementById('kb-bili-step-menu').style.display = 'block';
        document.getElementById('kb-bili-preview').style.display = 'none';
        setStatus('将爬取当前 B 站页面中可见的视频或专栏链接');
    }

    function showPreview() {
        document.getElementById('kb-bili-step-menu').style.display = 'none';
        document.getElementById('kb-bili-preview').style.display = 'block';
    }

    /**
     * 等待页面内容加载出现
     */
    async function waitForContent() {
        var attempts = 0;
        while (attempts < 30) {
            var hasContent = document.querySelector(
                'a[href*="/video/BV"], a[href*="/opus/"], a[href*="/read/cv"], ' +
                '.bili-video-card, .small-item, .video-page-card, .list-item, [class*="video-card"]'
            );
            if (hasContent) return true;
            await new Promise(function(resolve) { setTimeout(resolve, 1000); });
            attempts++;
        }
        return false;
    }

    /**
     * 自动滚动页面以加载所有内容（懒加载）
     */
    async function autoScroll() {
        var lastHeight = document.body.scrollHeight;
        var noChangeCount = 0;
        var attempts = 0;
        var maxAttempts = 80;

        while (noChangeCount < 5 && attempts < maxAttempts) {
            window.scrollTo(0, document.body.scrollHeight);
            await new Promise(function(resolve) { setTimeout(resolve, 1500); });

            var newHeight = document.body.scrollHeight;
            if (newHeight === lastHeight) {
                noChangeCount++;
            } else {
                noChangeCount = 0;
                lastHeight = newHeight;
            }
            attempts++;
        }

        window.scrollTo(0, 0);
    }

    async function startCrawl(type) {
        setStatus('正在滚动加载所有' + (type === 'video' ? '视频' : '专栏') + '内容...');

        await waitForContent();

        setStatus('正在自动滚动页面以加载全部内容...');
        await autoScroll();

        setStatus(type === 'video' ? '正在解析视频...' : '正在解析专栏...');
        var items = type === 'video' ? crawlVideosFromDom() : crawlArticlesFromDom();

        if (!items.length) {
            setStatus('当前页面未找到' + (type === 'video' ? '视频' : '专栏') + '，请确认页面正确');
            return;
        }

        pendingItems = items;
        renderPreview();
        showPreview();
        setStatus('共找到 ' + items.length + ' 条，可编辑标题后导入知识库');
    }

    /**
     * 检测 URL 中的自动爬取参数并自动执行
     */
    async function checkAutoCrawl() {
        var hash = location.hash || '';
        var match = hash.match(/kbautocrawl=(video|article)/);
        if (!match) return;

        var type = match[1];
        history.replaceState(null, '', location.pathname + location.search);

        panelOpen = true;
        var panel = document.getElementById('kb-bili-float-panel');
        var fab = document.getElementById('kb-bili-float-fab');
        if (panel) panel.classList.add('open');
        if (fab) fab.classList.add('active');

        var urlEl = document.getElementById('kb-bili-page-url');
        if (urlEl) urlEl.textContent = '自动爬取模式 · 当前页面：' + location.href;

        setStatus('将在 1 秒后开始自动爬取' + (type === 'video' ? '视频' : '专栏') + '...');

        await new Promise(function(resolve) { setTimeout(resolve, 1000); });

        await startCrawl(type);
    }

    function setAllSelected(selected) {
        pendingItems.forEach((item) => { item.selected = selected; });
        renderPreview();
    }

    function renderPreview() {
        const list = document.getElementById('kb-bili-list');
        if (!list) return;
        list.innerHTML = '';

        pendingItems.forEach((item, index) => {
            const row = document.createElement('div');
            row.className = 'kb-bili-item';

            // 处理封面 URL
            let coverUrl = item.cover || '';
            if (coverUrl && coverUrl.startsWith('//')) {
                coverUrl = 'https:' + coverUrl;
            }

            const coverHtml = coverUrl
                ? `<img src="${escapeHtml(coverUrl)}" alt="" onerror="this.style.display='none'; this.parentElement.innerHTML='<div class=\\'kb-bili-cover-ph\\'>${item.type === 'video' ? '视频' : '专栏'}</div>';">`
                : `<div class="kb-bili-cover-ph">${item.type === 'video' ? '视频' : '专栏'}</div>`;

            row.innerHTML = `
                <label><input type="checkbox" ${item.selected ? 'checked' : ''}></label>
                ${coverHtml}
                <div>
                    <input type="text" class="kb-bili-title" value="${escapeHtml(item.title)}" placeholder="标题">
                    <a href="${escapeHtml(item.url)}" target="_blank" rel="noopener">${escapeHtml(item.url)}</a>
                </div>
            `;

            row.querySelector('input[type="checkbox"]').addEventListener('change', (e) => {
                pendingItems[index].selected = e.target.checked;
            });
            row.querySelector('.kb-bili-title').addEventListener('input', (e) => {
                pendingItems[index].title = e.target.value;
            });

            list.appendChild(row);
        });
    }

    function confirmImport() {
        const selected = pendingItems.filter((item) => item.selected && item.title.trim());
        if (!selected.length) {
            alert('请至少选择一条有效内容');
            return;
        }

        let kbUrl = getKbUrl();
        if (!kbUrl) {
            kbUrl = prompt('请输入知识库网站地址（index.html 的完整路径或 URL）', 'https://chenkei123.github.io/bycqzsk/');
            if (!kbUrl) return;
            setKbUrl(kbUrl);
        }

        // 规范化知识库 URL
        kbUrl = kbUrl.trim();
        
        // 确保 URL 有协议
        if (kbUrl.startsWith('//')) {
            kbUrl = 'https:' + kbUrl;
        } else if (!kbUrl.match(/^https?:\/\//i)) {
            // 如果没有协议，尝试添加 https://
            kbUrl = 'https://' + kbUrl;
        }
        
        // 确保 URL 以 / 结尾或指向 index.html
        if (!kbUrl.endsWith('/') && !kbUrl.endsWith('.html')) {
            kbUrl += '/';
        }

        const type = selected[0].type;
        
        // 构建导入数据
        const importData = {
            type,
            items: selected.map((item) => ({
                type: item.type,
                title: item.title.trim(),
                url: item.url,
                cover: item.cover,
                desc: item.desc
            }))
        };

        // 使用 encodeURIComponent + btoa 编码数据
        let payload;
        try {
            payload = btoa(unescape(encodeURIComponent(JSON.stringify(importData))));
        } catch (e) {
            console.error('编码导入数据失败:', e);
            alert('数据编码失败，请重试');
            return;
        }

        // 构建目标 URL（移除 hash 避免重复）
        const baseUrl = kbUrl.split('#')[0];
        const target = baseUrl + '#kbimport=' + encodeURIComponent(payload);

        // 如果知识库页面本来就开着（本页由它用 window.open 打开，opener 仍在），
        // 直接把数据 postMessage 回去，不再新开标签页。
        try {
            if (window.opener && !window.opener.closed) {
                var kbOrigin = '*';
                try { kbOrigin = new URL(kbUrl).origin; } catch (e) {}
                window.opener.postMessage({ __kbImport: true, importData: importData }, kbOrigin);
                try { window.opener.focus(); } catch (e) {}
                setStatus('已把 ' + selected.length + ' 条内容发送到已打开的知识库页面');
                alert('已把 ' + selected.length + ' 条内容发送到已打开的知识库页面，请回到该页面确认导入');
                return;
            }
        } catch (e) {
            console.warn('[知识库] 发送到已打开页面失败，回退到新标签页:', e);
        }

        console.log('[知识库] 正在跳转到:', target);
        
        // 尝试多种方式打开
        try {
            const newWindow = window.open(target, '_blank');
            if (!newWindow || newWindow.closed || typeof newWindow.closed === 'undefined') {
                // 弹窗被阻止，尝试当前页面跳转
                if (confirm('新窗口可能被浏览器阻止。是否在当前页面打开知识库？')) {
                    window.location.href = target;
                }
            } else {
                setStatus('已打开知识库页面，请在知识库中确认导入');
                alert('已在新标签页打开知识库，请在知识库悬浮窗中确认导入 ' + selected.length + ' 条内容');
            }
        } catch (e) {
            console.error('打开知识库失败:', e);
            if (confirm('无法自动打开知识库。是否手动复制导入数据？')) {
                // 提供手动复制选项
                const dataStr = JSON.stringify(importData, null, 2);
                navigator.clipboard.writeText(dataStr).then(function() {
                    alert('导入数据已复制到剪贴板，请手动粘贴到知识库');
                }).catch(function() {
                    prompt('请复制以下导入数据:', dataStr);
                });
            }
        }
    }

    function updateFabVisibility() {
        const fab = document.getElementById('kb-bili-float-fab');
        if (fab) {
            fab.style.display = isEnabled() ? 'flex' : 'none';
        }
    }

    function enable(kbUrl) {
        localStorage.setItem(STORAGE.enabled, 'true');
        localStorage.setItem(STORAGE.dev, 'true');
        if (kbUrl) setKbUrl(kbUrl);
        createUI();
        updateFabVisibility();
        checkAutoCrawl();
        console.log('[知识库] B站悬浮窗已开启');
    }

    function disable() {
        localStorage.setItem(STORAGE.enabled, 'false');
        updateFabVisibility();
        closePanel();
        console.log('[知识库] B站悬浮窗已关闭');
    }

    function mount() {
        if (isEnabled()) {
            createUI();
            checkAutoCrawl();
        }
    }

    window.__KBBiliFloat = {
        enable,
        disable,
        mount,
        crawlVideosFromDom,
        crawlArticlesFromDom,
        isEnabled
    };

  window.KBDevBili = {
        enable(kbUrl) { enable(kbUrl); },
        disable() { disable(); },
        status() {
            console.log({
                floatEnabled: isEnabled(),
                kbUrl: getKbUrl(),
                page: location.href
            });
        }
    };

    if (isEnabled()) {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', mount);
        } else {
            mount();
        }
    }

    let lastHref = location.href;
    setInterval(() => {
        if (location.href !== lastHref) {
            lastHref = location.href;
            const urlEl = document.getElementById('kb-bili-page-url');
            if (urlEl && panelOpen) {
                urlEl.textContent = '当前页面：' + location.href;
            }
        }
    }, 800);
})();
