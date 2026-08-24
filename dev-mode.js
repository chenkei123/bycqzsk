// 开发者模式管理（仅通过控制台命令切换）

(function () {
    function isDeveloperMode() {
        return localStorage.getItem('developerMode') === 'true';
    }

    function isFloatCrawlerEnabled() {
        return isDeveloperMode() && localStorage.getItem('floatCrawlerEnabled') === 'true';
    }

    function reloadWithMode() {
        if (typeof uiManager !== 'undefined' && uiManager.checkDeveloperMode) {
            uiManager.checkDeveloperMode();
        }
        if (window.__floatCrawler && window.__floatCrawler.updateVisibility) {
            window.__floatCrawler.updateVisibility();
        }
    }

        window.KBDev = {
            enable() {
                try {
                    localStorage.setItem('developerMode', 'true');
                } catch (e) {
                    // 配额满时清理非关键数据后再设置
                    console.warn('[知识库] localStorage 配额不足，正在清理非关键数据...');
                    // 优先清理最大的数据项（备份），保留关系图谱等用户数据
                    var keysToClear = ['kb_searchIndex', 'bilibiliCrawledItems'];
                    keysToClear.forEach(function(k) {
                        try { localStorage.removeItem(k); } catch (_) {}
                    });
                    // 如果清理后仍不足，再清理关系图谱数据（IndexedDB）
                    try {
                        localStorage.setItem('developerMode', 'true');
                    } catch (e2) {
                        // 尝试清空 IndexedDB 图缓存释放空间
                        if (typeof videoDB !== 'undefined' && videoDB.clearAllGraphData) {
                            videoDB.clearAllGraphData().catch(function(){});
                        }
                        try {
                            localStorage.setItem('developerMode', 'true');
                        } catch (e3) {
                            console.error('[知识库] 清理后仍无法设置 developerMode:', e3);
                            alert('无法切换到开发者模式：浏览器存储空间已满。请手动清除浏览器缓存后重试。');
                            return;
                        }
                    }
                }
                console.log('[知识库] 已切换为开发者模式，正在刷新页面...');
                location.reload();
            },

            disable() {
                try { localStorage.removeItem('developerMode'); } catch (e) {}
                try { localStorage.removeItem('floatCrawlerEnabled'); } catch (e) {}
                console.log('[知识库] 已切换为游客模式，正在刷新页面...');
                location.reload();
            },

        enableFloat() {
            if (!isDeveloperMode()) {
                console.warn('[知识库] 请先执行 KBDev.enable() 开启开发者模式');
                return;
            }
            localStorage.setItem('floatCrawlerEnabled', 'true');
            console.log('[知识库] 本站爬取悬浮窗已开启');
            console.log('[知识库] 要在 B 站页面显示悬浮窗，请复制「B站激活书签」或「油猴脚本」并在 B 站使用');
            reloadWithMode();
        },

        disableFloat() {
            localStorage.setItem('floatCrawlerEnabled', 'false');
            console.log('[知识库] 爬取悬浮窗已关闭');
            reloadWithMode();
        },

        toggleFloat() {
            if (!isDeveloperMode()) {
                console.warn('[知识库] 请先执行 KBDev.enable() 开启开发者模式');
                return;
            }
            if (isFloatCrawlerEnabled()) {
                this.disableFloat();
            } else {
                this.enableFloat();
            }
        },

        clearGraph() {
            if (typeof videoDB !== 'undefined' && videoDB.clearAllGraphData) {
                videoDB.clearAllGraphData().then(function(){ console.log('[知识库] 图缓存已清空'); })
                                         .catch(function(e){ console.error('清空图缓存失败', e); });
            } else {
                console.warn('[知识库] videoDB 未初始化，无法清空图缓存');
            }
        },

        status() {
            console.log({
                mode: isDeveloperMode() ? '开发者' : '游客',
                floatCrawler: isFloatCrawlerEnabled() ? '已开启' : '已关闭',
                commands: {
                    enable: 'KBDev.enable()',
                    disable: 'KBDev.disable()',
                    enableFloat: 'KBDev.enableFloat()',
                    disableFloat: 'KBDev.disableFloat()',
                    toggleFloat: 'KBDev.toggleFloat()',
                    clearGraph: 'KBDev.clearGraph()'
                }
            });
        }
    };

    window.isDeveloperMode = isDeveloperMode;
    window.isFloatCrawlerEnabled = isFloatCrawlerEnabled;
})();
