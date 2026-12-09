/* ============================================================
 * 批量添加关键词模块（加载矩阵 D2 · 面板级懒加载）
 * 首次点击「批量添加关键词」时才加载（见 UIManager._ensureBatchTagsModule）。
 * 方法挂到 UIManager.prototype；弹窗内事件绑定由 __bindBatchTagsModule 完成。
 * ============================================================ */

(function () {
    'use strict';

    if (typeof UIManager === 'undefined') {
        console.warn('[ui-batch-tags] UIManager 未定义，模块未注册');
        return;
    }

    Object.assign(UIManager.prototype, {
    async showBatchTagsModal() {
        if (!this.isDeveloper) {
            this.showError('您没有权限执行此操作');
            return;
        }

        // 重置状态
        this.batchTagsSelectedIds.clear();
        if (this.elements.batchTagsSearch) this.elements.batchTagsSearch.value = '';
        if (this.elements.batchTagsInput) this.elements.batchTagsInput.value = '';

        // 加载所有链接数据
        this._batchTagsAllVideos = [];
        try {
            this._batchTagsAllVideos = await videoDB.getAllVideos();
        } catch (e) {
            console.warn('获取视频列表失败:', e);
        }

        // 如果当前在批量管理模式下且有已选中的链接，预选它们
        if (this.batchMode && this.selectedVideoIds.size > 0) {
            this.selectedVideoIds.forEach(id => this.batchTagsSelectedIds.add(id));
        }

        this.elements.batchTagsModal?.classList.remove('hidden');
        this.renderBatchTagsList();
        this.updateBatchTagsSelectedCount();
    }
,
    hideBatchTagsModal() {
        this.elements.batchTagsModal?.classList.add('hidden');
    }
,
    updateBatchTagsSelectedCount() {
        if (this.elements.batchTagsSelectedCount) {
            this.elements.batchTagsSelectedCount.textContent = this.batchTagsSelectedIds.size;
        }
    }
,
    renderBatchTagsList() {
        if (!this.elements.batchTagsList) return;
        var listEl = this.elements.batchTagsList;
        listEl.innerHTML = '';

        var allVideos = this._batchTagsAllVideos || [];
        var searchTerm = (this.elements.batchTagsSearch?.value || '').trim().toLowerCase();

        // 搜索过滤
        var filtered = allVideos;
        if (searchTerm) {
            filtered = allVideos.filter(function(v) {
                return (v.title || '').toLowerCase().indexOf(searchTerm) >= 0 ||
                       (v.desc || '').toLowerCase().indexOf(searchTerm) >= 0;
            });
        }

        if (filtered.length === 0) {
            listEl.innerHTML = '<div style="text-align:center;padding:20px;color:var(--text-muted);font-size:14px;">未找到匹配的链接</div>';
            return;
        }

        var self = this;
        filtered.forEach(function(video) {
            var item = document.createElement('div');
            var isSelected = self.batchTagsSelectedIds.has(video.id);
            item.className = 'batch-tags-item' + (isSelected ? ' selected' : '');
            item.style.cssText = 'display:flex;align-items:center;gap:8px;padding:8px 10px;margin-bottom:4px;border-radius:6px;cursor:pointer;border:2px solid ' + (isSelected ? 'var(--primary-color)' : 'transparent') + ';background:' + (isSelected ? 'rgba(59,130,246,0.08)' : 'var(--bg-secondary)') + ';transition:all 0.15s ease;';

            var typeLabel = video.type === 'article' ? '【文章】' : '【视频】';
            var coverHtml = video.cover
                ? '<img src="' + self.escapeHtml(video.cover) + '" style="width:32px;height:32px;border-radius:4px;object-fit:cover;flex-shrink:0;" referrerpolicy="no-referrer" onerror="this.style.display=\'none\'">'
                : '<div style="width:32px;height:32px;border-radius:4px;background:var(--bg-primary);display:flex;align-items:center;justify-content:center;font-size:10px;flex-shrink:0;">' + (video.type === 'article' ? '文' : '视') + '</div>';

            item.innerHTML = coverHtml +
                '<div style="flex:1;min-width:0;">' +
                    '<div style="font-size:13px;font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">' + typeLabel + self.escapeHtml(video.title || '无标题') + '</div>' +
                    '<div style="font-size:11px;color:var(--text-muted);margin-top:2px;">' + (video.tags && video.tags.length > 0 ? '关键词: ' + video.tags.slice(0, 5).map(function(t) { return self.escapeHtml(t); }).join(', ') : '无关键词') + '</div>' +
                '</div>' +
                (isSelected ? '<span style="color:var(--primary-color);font-size:16px;">✓</span>' : '');

            item.addEventListener('click', function() {
                if (self.batchTagsSelectedIds.has(video.id)) {
                    self.batchTagsSelectedIds.delete(video.id);
                } else {
                    self.batchTagsSelectedIds.add(video.id);
                }
                self.renderBatchTagsList();
                self.updateBatchTagsSelectedCount();
            });

            listEl.appendChild(item);
        });
    }

    // ==================== 规则式打标签 ====================

    /**
     * 解析规则文本：每行「标题包含词 => 标签1,标签2」
     * 命中判断与 getAutoCategoryByTitle 一致：统一半角括号为全角并去除空白
     */,
    _parseBatchTagRules(text) {
        var rules = [];
        var lines = String(text || '').split(/\n+/);
        for (var i = 0; i < lines.length; i++) {
            var line = lines[i].trim();
            if (!line || line.indexOf('=>') < 0) continue;
            var parts = line.split('=>');
            var needle = String(parts[0] || '').trim();
            var tags = String(parts[1] || '').split(/[,，、\s]+/).map(function (t) { return t.trim(); }).filter(function (t) { return t; });
            if (needle && tags.length > 0) {
                rules.push({
                    needle: needle,
                    normalized: needle.replace(/\(/g, '（').replace(/\)/g, '）').replace(/\s+/g, ''),
                    tags: tags
                });
            }
        }
        return rules;
    }
,
    _matchBatchTagRule(video, rule) {
        var normalized = String(video.title || '')
            .replace(/\(/g, '（').replace(/\)/g, '）').replace(/\s+/g, '');
        return normalized.indexOf(rule.normalized) >= 0;
    }
,
    previewBatchTagRules() {
        if (!this.elements.batchTagRulesInfo) return;
        var rules = this._parseBatchTagRules(this.elements.batchTagRules?.value);
        if (rules.length === 0) {
            this.elements.batchTagRulesInfo.textContent = '没有可用规则（格式：标题包含词 => 标签1,标签2）';
            return;
        }
        var allVideos = this._batchTagsAllVideos || [];
        var hitTotal = 0;
        var parts = [];
        rules.forEach(function (rule) {
            var hit = allVideos.filter(function (v) {
                var normalized = String(v.title || '').replace(/\(/g, '（').replace(/\)/g, '）').replace(/\s+/g, '');
                return normalized.indexOf(rule.normalized) >= 0;
            }).length;
            hitTotal += hit;
            parts.push('「' + rule.needle + '」' + hit + ' 条');
        });
        this.elements.batchTagRulesInfo.textContent = parts.join('，') + '（共命中 ' + hitTotal + ' 条）';
    }
,
    async applyBatchTagRules() {
        if (!this.isDeveloper) {
            this.showError('您没有权限执行此操作');
            return;
        }
        var rules = this._parseBatchTagRules(this.elements.batchTagRules?.value);
        if (rules.length === 0) {
            this.showError('没有可用规则（格式：标题包含词 => 标签1,标签2）');
            return;
        }
        var allVideos = this._batchTagsAllVideos || [];
        if (allVideos.length === 0) {
            this.showError('暂无可处理的内容');
            return;
        }

        this.showLoading('正在按规则打标签...');
        var self = this;
        var changedCount = 0;
        var tagWrites = 0;

        try {
            for (var vi = 0; vi < allVideos.length; vi++) {
                var video = allVideos[vi];
                var addTags = [];
                rules.forEach(function (rule) {
                    if (self._matchBatchTagRule(video, rule)) {
                        rule.tags.forEach(function (t) {
                            if (addTags.indexOf(t) < 0) addTags.push(t);
                        });
                    }
                });
                if (addTags.length === 0) continue;

                // 与现有「批量添加关键词」一致：管理员模式写 tags，否则写 userTags
                var targetField = (self.keywordMode === 'admin' && self.isDeveloper) ? 'tags' : 'userTags';
                var existing = Array.isArray(video[targetField]) ? video[targetField].slice() : [];
                var merged = existing.slice();
                for (var ti = 0; ti < addTags.length; ti++) {
                    if (merged.indexOf(addTags[ti]) < 0) merged.push(addTags[ti]);
                }
                if (merged.length === existing.length) continue;   // 无新增，跳过

                var updateData = {};
                updateData[targetField] = merged;
                try {
                    await coreService.updateVideo(video.id, updateData);
                    changedCount++;
                    tagWrites += addTags.length;
                } catch (e) {
                    console.error('规则打标签失败:', video.title, e);
                }
            }

            if (changedCount > 0) {
                // 同步内存列表的标签，便于连续应用多条规则
                try {
                    var fresh = await videoDB.getAllVideos();
                    this._batchTagsAllVideos = fresh;
                    this.renderBatchTagsList();
                } catch (e) { /* 忽略刷新失败 */ }
                this.showSuccess('按规则为 ' + changedCount + ' 条内容新增了标签（共写入 ' + tagWrites + ' 个标签）');
            } else {
                this.showSuccess('规则已执行，没有内容需要新增标签');
            }
        } catch (error) {
            console.error('规则式打标签失败:', error);
            this.showError('规则式打标签失败，请重试');
        } finally {
            this.hideLoading();
        }
    }
,
    async confirmBatchAddTags() {
        if (this.batchTagsSelectedIds.size === 0) {
            this.showError('请先选择要添加关键词的链接');
            return;
        }

        var tagsStr = this.elements.batchTagsInput?.value || '';
        var newTags = tagsStr.split(/[,\n，、\s]+/).map(function(t) { return t.trim(); }).filter(function(t) { return t; });

        if (newTags.length === 0) {
            this.showError('请输入至少一个关键词');
            return;
        }

        this.showLoading('正在批量添加关键词...');

        var successCount = 0;
        var failCount = 0;
        var self = this;

        try {
            // 一次性获取所有视频，建立 id -> video 映射
            var allVideos = await videoDB.getAllVideos();
            var videoMap = {};
            allVideos.forEach(function(v) { videoMap[v.id] = v; });

            for (const videoId of this.batchTagsSelectedIds) {
                try {
                    var video = videoMap[videoId];
                    if (!video) {
                        failCount++;
                        continue;
                    }

                    // 根据关键词模式选择写入字段
                    var targetField = (self.keywordMode === 'admin' && self.isDeveloper) ? 'tags' : 'userTags';

                    // 合并关键词（去重）
                    var existingTags = Array.isArray(video[targetField]) ? video[targetField].slice() : [];
                    for (var ti = 0; ti < newTags.length; ti++) {
                        if (existingTags.indexOf(newTags[ti]) < 0) {
                            existingTags.push(newTags[ti]);
                        }
                    }

                    // 更新数据库
                    var updateData = {};
                    updateData[targetField] = existingTags;
                    await coreService.updateVideo(videoId, updateData);
                    successCount++;
                } catch (e) {
                    console.error('添加关键词失败:', videoId, e);
                    failCount++;
                }
            }

            if (failCount === 0) {
                this.showSuccess('成功为 ' + successCount + ' 个链接添加关键词');
            } else {
                this.showError('添加完成：成功 ' + successCount + ' 个，失败 ' + failCount + ' 个');
            }

            this.hideBatchTagsModal();
            // 刷新视图
            await this.renderCurrentView();
        } catch (error) {
            console.error('批量添加关键词失败:', error);
            this.showError('批量添加关键词失败，请重试');
        } finally {
            this.hideLoading();
        }
    }
    });

    // 模块级事件绑定（弹窗内控件；由 _ensureBatchTagsModule 在脚本加载后调用）
    window.__bindBatchTagsModule = function (ui) {
        if (ui._batchTagsBound) return;
        ui._batchTagsBound = true;
        if (ui.elements.closeBatchTagsModal) {
            ui.elements.closeBatchTagsModal.addEventListener('click', function () { ui.hideBatchTagsModal(); });
        }
        if (ui.elements.cancelBatchTags) {
            ui.elements.cancelBatchTags.addEventListener('click', function () { ui.hideBatchTagsModal(); });
        }
        if (ui.elements.confirmBatchTags) {
            ui.elements.confirmBatchTags.addEventListener('click', function () { ui.confirmBatchAddTags(); });
        }
        if (ui.elements.batchTagsClearBtn) {
            ui.elements.batchTagsClearBtn.addEventListener('click', function () {
                ui.batchTagsSelectedIds.clear();
                ui.renderBatchTagsList();
                ui.updateBatchTagsSelectedCount();
            });
        }
        if (ui.elements.batchTagsSearch) {
            ui.elements.batchTagsSearch.addEventListener('input', function () { ui.renderBatchTagsList(); });
        }
        if (ui.elements.batchTagRulesPreview) {
            ui.elements.batchTagRulesPreview.addEventListener('click', function () { ui.previewBatchTagRules(); });
        }
        if (ui.elements.batchTagRulesApply) {
            ui.elements.batchTagRulesApply.addEventListener('click', function () { ui.applyBatchTagRules(); });
        }
    };
})();
