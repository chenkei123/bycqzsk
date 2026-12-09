/* ============================================================
 * 关系图谱页应用逻辑（自 relations.html 内联脚本外置，加载矩阵 D0·defer）
 * 依赖：models.js / db.js / core.js / scan-core.js / graph-tools.js / semantic.js
 * ============================================================ */

// 关系图谱页面：打开时先拉取线上数据，有更新则应用后重载一次
    document.addEventListener('DOMContentLoaded', function () {
        if (window.KBCloudSync) { window.KBCloudSync.initLite(); }
    });

// 关系类型体系：可按需增删（id 唯一即可）；空 type 表示未分类
        var EDGE_TYPES = [
            { id: 'series', name: '系列/续作' },
            { id: 'compare', name: '对比' },
            { id: 'ref', name: '参考/引用' },
            { id: 'same-up', name: '同一UP' },
            { id: 'timing', name: '时间线前后' },
            { id: 'other', name: '其他' }
        ];

        class RelationsGraph {

            constructor() {
                this.nodes = [];
                this.edges = [];
                this.isDragging = false;
                this.draggedNode = null;
                this.dragOffset = { x: 0, y: 0 };
                this.canvas = document.getElementById('relations-canvas');
                this.container = document.getElementById('relations-container');
                this.graphContent = document.getElementById('graph-content');
                this.nodeListContainer = document.getElementById('node-list-container');
                this.nodeListSearch = document.getElementById('node-list-search');
                this.nodeListSearchClear = document.getElementById('node-list-search-clear');
                this.nodeSearchKeyword = ''; // 可用节点搜索关键词
                this.visibleNodeIds = new Set();
                this.zoomLevel = 1;
                this.relationModal = document.getElementById('relation-modal');
                this.relationForm = document.getElementById('relation-form');
                this.sourceNodeSelect = document.getElementById('source-node');
                this.targetNodeSelect = document.getElementById('target-node');
                this.relationLabelInput = document.getElementById('relation-label');
                this.nodeRelationsPanel = document.getElementById('node-relations-panel');
                this.nodeRelationsList = document.getElementById('node-relations-list');
                this.addRelationFromNodeBtn = document.getElementById('add-relation-from-node-btn');
                this.nodeModal = document.getElementById('node-modal');
                this.nodeForm = document.getElementById('node-form');
                this.isDeveloper = this.checkDeveloperMode();
                var savedMode = null;
                try { savedMode = localStorage.getItem('kb_graphMode'); } catch (e) {}
                this.graphMode = savedMode || 'video';
                if (typeof initVideoDB === 'function') {
                    initVideoDB();
                }
                this.init();
            }

            checkDeveloperMode() {
                const isLocalhost = window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
                const isDevMode = localStorage.getItem('developerMode') === 'true';
                return isLocalhost || isDevMode;
            }

            async init() {
                await this.loadNodes();
                this.initEventListeners();
                this.applyGraphMode();
                this.renderGraph();
                await this.loadSavedGraph();
                // 从 IndexedDB 恢复持久化的关系数据（作为 localStorage 被清理后的双保险）
                await this.restoreEdgesFromIndexedDB();
                this.updateAdminUI();
                this.initAutoScan();
                this.initEdgeEdit();
                this.initPathQuery();
                this.initAnalysis();
                this.initRelayout();
                this.initUndoRedo();
                this.initBatchMultiSelect();
                this.initExportGraph();
                this.initImportGraph();
                this.initSemanticScan();
                this.initSnapshots();
                this.initReplay();
                this.initMinimap();
            }

            updateAdminUI() {
                var devBtns = [
                    'add-node-btn',
                    'add-relation-btn',
                    'clear-all-btn',
                    'show-master-graph-btn',
                    'edit-in-growth-btn'
                ];
                devBtns.forEach(function(id) {
                    var btn = document.getElementById(id);
                    if (btn) {
                        btn.style.display = this.isDeveloper ? 'inline-block' : 'none';
                    }
                }, this);
                // 导航栏「生长线」链接仅开发者可见
                var navGrowth = document.getElementById('nav-growth-graph');
                if (navGrowth) {
                    navGrowth.style.display = this.isDeveloper ? '' : 'none';
                }
            }

            applyGraphMode() {
                // 高亮当前模式按钮
                var videoBtn = document.getElementById('graph-mode-video');
                var articleBtn = document.getElementById('graph-mode-article');
                if (videoBtn && articleBtn) {
                    videoBtn.className = 'btn btn-sm ' + (this.graphMode === 'video' ? 'btn-primary' : 'btn-secondary');
                    articleBtn.className = 'btn btn-sm ' + (this.graphMode === 'article' ? 'btn-primary' : 'btn-secondary');
                }
            }

            setGraphMode(mode) {
                this.graphMode = mode;
                try {
                    localStorage.setItem('kb_graphMode', mode);
                } catch (e) {
                    console.warn('[setGraphMode] 保存模式到 localStorage 失败（可能超出配额）:', e);
                }
                this.applyGraphMode();
                this.visibleNodeIds.clear();
                this.renderGraph();
                this.updateNodeList();
            }

            getFilteredNodes() {
                if (this.graphMode === 'all') return this.nodes;
                return this.nodes.filter(function(n) {
                    // 自定义节点（无 type）始终显示；有 type 的按模式过滤
                    return !n.type || n.type === this.graphMode;
                }.bind(this));
            }

            getFilteredEdges() {
                var modeNodes = this.getFilteredNodes();
                var modeIds = new Set(modeNodes.map(function(n) { return n.id; }));
                var typeFilter = this.edgeTypeFilter || '';
                return this.edges.filter(function(e) {
                    if (!modeIds.has(e.source) || !modeIds.has(e.target)) return false;
                    if (typeFilter && (e.type || '') !== typeFilter) return false;
                    return true;
                });
            }

            _edgeTypeName(type) {
                for (var i = 0; i < EDGE_TYPES.length; i++) {
                    if (EDGE_TYPES[i].id === type) return EDGE_TYPES[i].name;
                }
                return '';
            }

            _populateEdgeTypeFilter() {
                var sel = document.getElementById('edge-type-filter');
                if (!sel) return;
                var html = '<option value="">全部关系</option>';
                EDGE_TYPES.forEach(function (t) {
                    html += '<option value="' + t.id + '">' + t.name + '</option>';
                });
                sel.innerHTML = html;
            }

            async loadNodes() {
                try {
                    await videoDB.init();
                    const videos = await videoDB.getAllVideos();
                    this.nodes = videos.map((video, index) => ({
                        id: video.id,
                        title: video.title,
                        type: video.type || 'video',
                        url: video.url || '',
                        desc: video.desc || '',
                        tags: video.tags || [],
                        addDate: video.addDate || 0,
                        x: 100 + (index % 3) * 200,
                        y: 100 + Math.floor(index / 3) * 150
                    }));
                    this.updateNodeList();
                    this.updateNodeSelects();
                } catch (error) {
                    console.error('加载节点失败:', error);
                }
            }

            initEventListeners() {
                // 视口剔除：滚动后延迟补渲染
                if (this.container) {
                    this.container.addEventListener('scroll', () => {
                        this._scheduleCullRender();
                        this.drawMinimap();
                    }, { passive: true });
                }
                // 可用节点搜索功能（仅搜索可用节点列表）
                if (this.nodeListSearch) {
                    this.nodeListSearch.addEventListener('input', (e) => {
                        this.nodeSearchKeyword = e.target.value.trim();
                        // 显示/隐藏清除按钮
                        if (this.nodeListSearchClear) {
                            if (this.nodeSearchKeyword) {
                                this.nodeListSearchClear.classList.add('visible');
                            } else {
                                this.nodeListSearchClear.classList.remove('visible');
                            }
                        }
                        this.updateNodeList();
                    });
                }
                if (this.nodeListSearchClear) {
                    this.nodeListSearchClear.addEventListener('click', () => {
                        if (this.nodeListSearch) {
                            this.nodeListSearch.value = '';
                            this.nodeSearchKeyword = '';
                            this.nodeListSearchClear.classList.remove('visible');
                            this.updateNodeList();
                        }
                    });
                }

                // 关系模态框事件
                document.querySelector('#relation-modal .close')?.addEventListener('click', () => {
                    this.relationModal.style.display = 'none';
                });

                document.getElementById('cancel-relation').addEventListener('click', () => {
                    this.relationModal.style.display = 'none';
                });

                this.relationForm.addEventListener('submit', (e) => {
                    e.preventDefault();
                    this.addRelation();
                });

                // 节点模态框事件
                document.getElementById('node-modal-close')?.addEventListener('click', () => {
                    this.nodeModal.style.display = 'none';
                });
                document.getElementById('cancel-node')?.addEventListener('click', () => {
                    this.nodeModal.style.display = 'none';
                });
                this.nodeForm?.addEventListener('submit', (e) => {
                    e.preventDefault();
                    this.addCustomNode();
                });

                // 节点来源切换
                const nodeSourceType = document.getElementById('node-source-type');
                if (nodeSourceType) {
                    nodeSourceType.addEventListener('change', () => {
                        const isExisting = nodeSourceType.value === 'existing';
                        document.getElementById('node-existing-group').style.display = isExisting ? '' : 'none';
                        document.getElementById('node-custom-group').style.display = isExisting ? 'none' : '';
                    });
                }

                window.addEventListener('click', (e) => {
                    if (e.target === this.relationModal) {
                        this.relationModal.style.display = 'none';
                    }
                    if (e.target === this.nodeModal) {
                        this.nodeModal.style.display = 'none';
                    }
                });

                // 控制按钮事件
                document.getElementById('add-relation-btn').addEventListener('click', () => {
                    if (this.isDeveloper) {
                        this.relationModal.style.display = 'block';
                    }
                });

                document.getElementById('add-node-btn').addEventListener('click', async () => {
                    if (this.isDeveloper) {
                        // 每次打开模态框时重新加载下拉列表，确保显示最新数据
                        await this.loadExistingVideosForNodeSelect();
                        // 重置表单为默认状态（从已有视频中选择）
                        const sourceTypeSelect = document.getElementById('node-source-type');
                        if (sourceTypeSelect) sourceTypeSelect.value = 'existing';
                        document.getElementById('node-existing-group').style.display = '';
                        document.getElementById('node-custom-group').style.display = 'none';
                        this.nodeModal.style.display = 'block';
                    }
                });

                document.getElementById('clear-all-btn').addEventListener('click', () => {
                    if (confirm('确定要清空图谱显示吗？已扫描的关系将保留。')) {
                        this.visibleNodeIds.clear();
                        this.renderGraph();
                    }
                });

                document.getElementById('save-graph-btn').addEventListener('click', async () => {
                    await this.saveGraph();
                });

document.getElementById('load-graph-btn').addEventListener('click', async () => {
// 游客模式：先加载已保存图谱，若无则自动扫描节点关系
if (!this.isDeveloper) {
var hasSaved = false;
try { hasSaved = !!(await videoDB.loadGraphData('relationsGraph')); } catch (e) {}
if (hasSaved) {
await this.loadSavedGraph();
} else {
this.guestAutoScanAll();
}
} else {
await this.loadSavedGraph();
}
});

                // 显示总关系图谱（分批懒加载）
                document.getElementById('show-master-graph-btn')?.addEventListener('click', async () => {
                    await this.loadMasterGraph();
                });

                // 在生长线中编辑当前节点图谱
                document.getElementById('edit-in-growth-btn')?.addEventListener('click', async () => {
                    await this.editInGrowthGraph();
                });

                // 从当前节点添加关系（预填源节点）
                document.getElementById('add-relation-from-node-btn')?.addEventListener('click', () => {
                    if (!this.currentCenterNodeId) return;
                    // 打开关系模态框，预填源节点
                    this.updateNodeSelects();
                    if (this.sourceNodeSelect) this.sourceNodeSelect.value = this.currentCenterNodeId;
                    this.relationModal.style.display = 'block';
                });

                // 图谱模式切换
                document.getElementById('graph-mode-video')?.addEventListener('click', () => {
                    this.setGraphMode('video');
                });
                document.getElementById('graph-mode-article')?.addEventListener('click', () => {
                    this.setGraphMode('article');
                });

                // 可用节点面板折叠切换
                var toggleBtn = document.getElementById('node-list-toggle');
                var panel = document.getElementById('node-list-panel');
                if (toggleBtn && panel) {
                    // 恢复保存的状态
                    var savedState = null;
                    try { savedState = localStorage.getItem('kb_nodeListCollapsed'); } catch (e) {}
                    if (savedState === 'true') {
                        panel.classList.add('collapsed');
                        toggleBtn.textContent = '▶';
                    }
                    toggleBtn.addEventListener('click', function() {
                        var isCollapsed = panel.classList.toggle('collapsed');
                        toggleBtn.textContent = isCollapsed ? '▶' : '◀';
                        try {
                            localStorage.setItem('kb_nodeListCollapsed', isCollapsed);
                        } catch (e) {
                            console.warn('[节点列表折叠] 保存状态到 localStorage 失败（可能超出配额）:', e);
                        }
                        // 触发大小变化,让canvas或节点重绘
                        window.dispatchEvent(new Event('resize'));
                    });
                }

                // 可用节点刷新按钮
                var refreshBtn = document.getElementById('node-list-refresh');
                if (refreshBtn) {
                    refreshBtn.addEventListener('click', async () => {
                        refreshBtn.classList.add('spinning');
                        try {
                            await this.loadNodes();
                            this.updateNodeList();
                            this.updateNodeSelects();
                            // 如果当前有选中的中心节点，保持其可见性
                            if (this.currentCenterNodeId) {
                                this.showNodeWithRelations(this.currentCenterNodeId);
                            }
                        } catch (e) {
                            console.error('刷新节点列表失败:', e);
                        } finally {
                            refreshBtn.classList.remove('spinning');
                        }
                    });
                }

                // 容器事件
                this.container.addEventListener('mousedown', (e) => {
                    const nodeEl = e.target.closest('.node');
                    if (nodeEl && !e.target.closest('.node-remove-btn')) {
                        this.startDrag(e, nodeEl);
                    }
                });

                // 双击节点跳转到对应链接
                this.container.addEventListener('dblclick', (e) => {
                    const nodeEl = e.target.closest('.node');
                    if (nodeEl) {
                        const nodeId = nodeEl.dataset.nodeId;
                        const node = this.nodes.find(n => n.id === nodeId);
                        if (node && node.url) {
                            window.open(node.url, '_blank');
                        }
                    }
                });

                document.addEventListener('mousemove', (e) => {
                    this.drag(e);
                });

                document.addEventListener('mouseup', () => {
                    this.endDrag();
                });

                // 缩放控制
                document.getElementById('zoom-in-btn')?.addEventListener('click', () => {
                    this.zoomIn();
                });
                document.getElementById('zoom-out-btn')?.addEventListener('click', () => {
                    this.zoomOut();
                });
                document.getElementById('zoom-reset-btn')?.addEventListener('click', () => {
                    this.resetZoom();
                });

                // 鼠标滚轮缩放
                this.container.addEventListener('wheel', (e) => {
                    e.preventDefault();
                    var delta = e.deltaY > 0 ? 1 / 1.15 : 1.15;
                    this.setZoom(this.zoomLevel * delta);
                }, { passive: false });
            }

            startDrag(e, nodeEl) {
                this.isDragging = true;
                this.draggedNode = nodeEl;
                const rect = nodeEl.getBoundingClientRect();
                this.dragOffset.x = e.clientX - rect.left;
                this.dragOffset.y = e.clientY - rect.top;
            }

            drag(e) {
                if (!this.isDragging || !this.draggedNode) return;
                
                const graphRect = this.graphContent.getBoundingClientRect();
                const x = (e.clientX - graphRect.left - this.dragOffset.x) / this.zoomLevel;
                const y = (e.clientY - graphRect.top - this.dragOffset.y) / this.zoomLevel;
                
                this.draggedNode.style.left = `${Math.max(0, x)}px`;
                this.draggedNode.style.top = `${Math.max(0, y)}px`;
                
                const nodeId = this.draggedNode.dataset.nodeId;
                const node = this.nodes.find(n => n.id === nodeId);
                if (node) {
                    node.x = x;
                    node.y = y;
                    this.renderEdges();
                }
            }

            endDrag() {
                this.isDragging = false;
                this.draggedNode = null;
            }

            updateNodeList() {
                if (!this.nodeListContainer) return;
                this.nodeListContainer.innerHTML = '';
                var filtered = this.getFilteredNodes();
                // 应用搜索过滤（仅搜索可用节点列表，不影响图谱显示）
                var keyword = this.nodeSearchKeyword;
                if (keyword) {
                    var kw = keyword.toLowerCase();
                    filtered = filtered.filter(function (node) {
                        return (node.title && node.title.toLowerCase().indexOf(kw) >= 0) ||
                               (node.desc && node.desc.toLowerCase().indexOf(kw) >= 0) ||
                               (Array.isArray(node.tags) && node.tags.some(function (t) {
                                   return String(t).toLowerCase().indexOf(kw) >= 0;
                               }));
                    });
                }
                if (filtered.length === 0) {
                    var emptyMsg = document.createElement('div');
                    emptyMsg.style.cssText = 'text-align:center;color:var(--text-secondary,#8b8fa3);font-size:var(--font-size-sm);padding:16px 8px;';
                    emptyMsg.textContent = keyword ? '未找到匹配的节点' : '暂无可用节点';
                    this.nodeListContainer.appendChild(emptyMsg);
                    return;
                }
                filtered.forEach(node => {
                    const nodeItem = document.createElement('div');
                    nodeItem.className = 'node-item ' + (node.type || '');
                    if (this._multiSelectedIds && this._multiSelectedIds.has(node.id)) {
                        nodeItem.classList.add('multi-selected');
                    }
                    nodeItem.textContent = node.title || '未命名';
                    nodeItem.dataset.nodeId = node.id;
                    nodeItem.addEventListener('click', (e) => {
                        // Ctrl/⌘+点击：多选批量模式
                        if (e.ctrlKey || e.metaKey) {
                            this._toggleMultiSelect(node.id, nodeItem);
                            return;
                        }
                        // 普通点击：清除多选并查看该节点关系
                        if (this._multiSelectedIds && this._multiSelectedIds.size > 0) {
                            this.clearMultiSelect();
                            this.updateNodeList();
                        }
                        this.showNodeWithRelations(node.id);
                    });
                    this.nodeListContainer.appendChild(nodeItem);
                });
            }

            /**
             * 视口剔除辅助：计算当前视口对应的世界坐标范围（含边距）
             * zoom 由 graphContent 的 CSS zoom 实现，scrollLeft/top 需除以 zoom
             */
            _visibleWorldRect() {
                if (!this.container || !this.container.clientWidth) return null;
                var zoom = this.zoomLevel || 1;
                var left = this.container.scrollLeft / zoom;
                var top = this.container.scrollTop / zoom;
                var margin = 160;
                return {
                    left: left - margin,
                    top: top - margin,
                    right: left + this.container.clientWidth / zoom + margin,
                    bottom: top + this.container.clientHeight / zoom + margin
                };
            }

            /** 滚动/缩放后延迟补渲染（视口剔除） */
            _scheduleCullRender() {
                var self = this;
                if (this._cullTimer) clearTimeout(this._cullTimer);
                this._cullTimer = setTimeout(function () {
                    self._cullTimer = null;
                    if (self.visibleNodeIds && self.visibleNodeIds.size > 0) {
                        self.renderGraph();
                    }
                }, 120);
            }

            updateNodeSelects() {
                this.sourceNodeSelect.innerHTML = '<option value="">请选择源节点</option>';
                this.targetNodeSelect.innerHTML = '<option value="">请选择目标节点</option>';
                
                // 节点模态框中的下拉列表由按钮点击时单独填充，避免竞态

                var filtered = this.getFilteredNodes();
                filtered.forEach(node => {
                    const sourceOption = document.createElement('option');
                    sourceOption.value = node.id;
                    sourceOption.textContent = node.title;
                    this.sourceNodeSelect.appendChild(sourceOption);
                    
                    const targetOption = document.createElement('option');
                    targetOption.value = node.id;
                    targetOption.textContent = node.title;
                    this.targetNodeSelect.appendChild(targetOption);
                });
            }

            async loadExistingVideosForNodeSelect() {
                const nodeSelect = document.getElementById('node-select');
                if (!nodeSelect) return;

                nodeSelect.innerHTML = '<option value="">请选择已有视频/文章</option>';

                var videos = [];
                try {
                    if (typeof videoDB !== 'undefined' && videoDB) {
                        await videoDB.init();
                        videos = await videoDB.getAllVideos();
                    }
                } catch (e) {
                    console.error('loadExistingVideosForNodeSelect error:', e);
                }

                // 根据当前图谱模式过滤
                if (this.graphMode !== 'all') {
                    videos = videos.filter(function(v) { return v.type === this.graphMode; }.bind(this));
                }

                videos.forEach(video => {
                    const option = document.createElement('option');
                    option.value = video.id;
                    option.textContent = `[${video.type === 'video' ? '视频' : '文章'}] ${video.title}`;
                    option.dataset.type = video.type;
                    option.dataset.url = video.url || '';
                    option.dataset.title = video.title;
                    option.dataset.desc = video.desc || '';
                    option.dataset.tags = (video.tags || []).join(',');
                    nodeSelect.appendChild(option);
                });
            }

            addNodeToGraph(node) {
                const existingNode = this.graphContent.querySelector(`.node[data-node-id="${node.id}"]`);
                if (existingNode) return;
                
                const nodeEl = document.createElement('div');
                nodeEl.className = `node ${node.type}`;
                nodeEl.dataset.nodeId = node.id;
                nodeEl.style.left = `${node.x}px`;
                nodeEl.style.top = `${node.y}px`;
                nodeEl.innerHTML = `
                    <div class="node-type">${node.type === 'video' ? '视频' : '文章'}</div>
                    <div class="node-title">${node.title}</div>
                    ${node.isCustom ? '<div class="node-type" style="background:#fef3c7;color:#92400e;font-size:10px;padding:1px 4px;border-radius:4px;margin-top:2px;">自定义</div>' : ''}
                    <button class="btn btn-sm btn-secondary node-remove-btn" data-node-id="${node.id}" style="position:absolute;top:2px;right:2px;font-size:10px;padding:0 4px;">×</button>
                `;
                this.graphContent.appendChild(nodeEl);

                nodeEl.querySelector('.node-remove-btn')?.addEventListener('click', (e) => {
                    e.stopPropagation();
                    if (node.isCustom && confirm('确定要删除自定义节点「' + node.title + '」及其所有关联吗？')) {
                        // 高危动作前自动快照
                        this.createGraphSnapshot(false);
                        var beforeState = this._beginEdit();
                        this.nodes = this.nodes.filter(n => n.id !== node.id);
                        this.edges = this.edges.filter(ed => ed.source !== node.id && ed.target !== node.id);
                        this.visibleNodeIds.delete(node.id);
                        this._commitEdit('删除自定义节点', beforeState);
                        this.updateNodeList();
                        this.updateNodeSelects();
                        this.renderGraph();
                    } else {
                        this.visibleNodeIds.delete(node.id);
                        this.renderGraph();
                    }
                });
            }

            showNodeWithRelations(nodeId) {
                // 清空之前显示的节点，仅显示以当前节点为中心的关系
                this.visibleNodeIds.clear();
                this.visibleNodeIds.add(nodeId);
                // 记录当前中心节点（用于「在生长线中编辑」和增量扫描）
                this.currentCenterNodeId = nodeId;

                // ===== 径向布局：以选中节点为中心，按关系强度决定半径距离 =====
                this._applyRadialLayout(nodeId);

                // ===== 分批加载：初始只加载中心 + 关系最密切的若干节点 =====
                this._initRadialBatchLoad(nodeId);

                // 显示「在生长线中编辑」按钮（仅开发者模式）
                var editBtn = document.getElementById('edit-in-growth-btn');
                if (editBtn) editBtn.style.display = this.isDeveloper ? '' : 'none';

                this.renderGraph();
                this.renderNodeRelations(nodeId);
            }

            /**
             * 径向布局算法：以 centerNodeId 为中心，按关系强度决定半径
             * 关系越密切（共同标签/关键词越多）半径越小（距离越近）
             */
            _applyRadialLayout(centerNodeId) {
                var centerNode = this.nodes.find(function(n) { return n.id === centerNodeId; });
                if (!centerNode) return;

                // 中心节点放在 graph-content 的中心（3000×2000 画布的中心点）
                var CENTER_X = 1500;
                var CENTER_Y = 1000;
                centerNode.x = CENTER_X;
                centerNode.y = CENTER_Y;

                // 收集所有与中心节点有关系的节点
                var relatedNodes = [];
                for (var i = 0; i < this.edges.length; i++) {
                    var edge = this.edges[i];
                    var otherId = null;
                    if (edge.source === centerNodeId) {
                        otherId = edge.target;
                    } else if (edge.target === centerNodeId) {
                        otherId = edge.source;
                    }
                    if (otherId) {
                        var otherNode = this.nodes.find(function(n) { return n.id === otherId; });
                        if (otherNode) {
                            // 计算关系强度：共同标签数 + 描述关键词重叠数
                            var strength = this._computeRelationStrength(centerNode, otherNode, edge);
                            relatedNodes.push({ node: otherNode, strength: strength, edge: edge });
                        }
                    }
                }

                // 按关系强度排序（强的在前，距离近）
                relatedNodes.sort(function(a, b) { return b.strength - a.strength; });

                // 径向布局：将节点分布在同心圆环上
                // 关系强度高的在内圈（半径小），强度低的在外圈（半径大）
                var baseRadius = 250;   // 最内圈半径
                var radiusStep = 180;   // 每圈间隔
                var nodesPerRing = 8;   // 每圈最多节点数

                for (var j = 0; j < relatedNodes.length; j++) {
                    var item = relatedNodes[j];
                    // 根据强度决定环号：强度越高环号越小（越靠内）
                    // strength 1-2 -> ring 0, 3-4 -> ring 1, 5+ -> ring 2
                    var ringIndex = 0;
                    if (item.strength <= 2) ringIndex = 0;
                    else if (item.strength <= 4) ringIndex = 1;
                    else ringIndex = 2;

                    var ringRadius = baseRadius + ringIndex * radiusStep;
                    // 在该环内的角度位置
                    var posInRing = j % nodesPerRing;
                    var totalInRing = Math.min(nodesPerRing, relatedNodes.length - (ringIndex * nodesPerRing));
                    if (totalInRing === 0) totalInRing = 1;
                    var angle = (posInRing / totalInRing) * Math.PI * 2;

                    item.node.x = CENTER_X + Math.cos(angle) * ringRadius;
                    item.node.y = CENTER_Y + Math.sin(angle) * ringRadius;
                    // 记录关系强度，用于分批加载排序
                    item.node._relStrength = item.strength;
                    item.node._relRing = ringIndex;
                }

                // 滚动到中心
                this._scrollToCenter();
            }

            /**
             * 计算两个节点之间的关系强度
             * @returns {number} 强度值（越大越密切）
             */
            _computeRelationStrength(nodeA, nodeB, edge) {
                var strength = 0;

                // 1. 共同标签数量
                var tagsA = Array.isArray(nodeA.tags) ? nodeA.tags : [];
                var tagsB = Array.isArray(nodeB.tags) ? nodeB.tags : [];
                var commonTags = 0;
                for (var i = 0; i < tagsA.length; i++) {
                    for (var j = 0; j < tagsB.length; j++) {
                        if (String(tagsA[i]).trim() === String(tagsB[j]).trim()) {
                            commonTags++;
                            break;
                        }
                    }
                }
                strength += commonTags * 2;

                // 2. 描述关键词重叠数量
                var descA = (nodeA.desc || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ');
                var descB = (nodeB.desc || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ');
                var segsA = descA.split(/\s+/).filter(function(w) { return w.length >= 2; });
                var segsB = descB.split(/\s+/).filter(function(w) { return w.length >= 2; });
                var commonWords = 0;
                for (var k = 0; k < segsA.length; k++) {
                    if (segsB.indexOf(segsA[k]) >= 0) commonWords++;
                }
                strength += commonWords;

                // 3. 有边的关系至少强度 1
                if (edge) strength += 1;

                // 至少为 1，保证有关系的节点能显示
                return Math.max(1, strength);
            }

            /**
             * 滚动画布到中心节点位置
             */
            _scrollToCenter() {
                var self = this;
                // 延迟执行，等待 DOM 更新
                setTimeout(function() {
                    var container = self.container;
                    var zoom = self.zoomLevel || 1;
                    // 中心节点在 (1500, 1000)，滚动到让该点居中
                    var targetScrollLeft = 1500 - container.clientWidth / 2 / zoom;
                    var targetScrollTop = 1000 - container.clientHeight / 2 / zoom;
                    container.scrollLeft = targetScrollLeft;
                    container.scrollTop = targetScrollTop;
                }, 50);
            }

            /**
             * 分批加载初始化：以中心节点为中心，初始只加载关系最密切的若干节点
             * 其余节点在滚动/缩放时按需加载
             */
            _initRadialBatchLoad(centerNodeId) {
                // 收集所有与中心节点有关系的节点，按关系强度排序
                var related = [];
                for (var i = 0; i < this.edges.length; i++) {
                    var edge = this.edges[i];
                    var otherId = null;
                    if (edge.source === centerNodeId) otherId = edge.target;
                    else if (edge.target === centerNodeId) otherId = edge.source;
                    if (otherId) related.push(otherId);
                }

                // 去重
                var uniqueRelated = [];
                var seen = {};
                for (var j = 0; j < related.length; j++) {
                    if (!seen[related[j]]) {
                        seen[related[j]] = true;
                        uniqueRelated.push(related[j]);
                    }
                }

                // 按关系强度排序（已由 _applyRadialLayout 计算并存储在 _relStrength）
                var self = this;
                uniqueRelated.sort(function(a, b) {
                    var nodeA = self.nodes.find(function(n) { return n.id === a; });
                    var nodeB = self.nodes.find(function(n) { return n.id === b; });
                    var sA = (nodeA && nodeA._relStrength) || 1;
                    var sB = (nodeB && nodeB._relStrength) || 1;
                    return sB - sA;
                });

                // 保存完整关联列表用于懒加载
                this._radialAllRelated = uniqueRelated;
                this._radialLoadedCount = 0;

                // 初始批次：加载前 INITIAL_BATCH 个（关系最密切的）
                var INITIAL_BATCH = Math.min(8, uniqueRelated.length);
                this.visibleNodeIds.clear();
                this.visibleNodeIds.add(centerNodeId);
                for (var k = 0; k < INITIAL_BATCH; k++) {
                    this.visibleNodeIds.add(uniqueRelated[k]);
                }
                this._radialLoadedCount = INITIAL_BATCH;

                // 绑定懒加载（如果尚未绑定）
                this._bindRadialLazyLoad();
            }

            /**
             * 绑定径向布局的懒加载（滚动/缩放/拖动时触发）
             */
            _bindRadialLazyLoad() {
                if (this._radialLazyLoadBound) return;
                this._radialLazyLoadBound = true;
                var self = this;
                // 监听滚动
                this.container.addEventListener('scroll', function() {
                    self._checkRadialLazyLoad();
                });
                // 监听缩放（zoom 变化后检查）
                var origApplyZoom = this.applyZoom.bind(this);
                this.applyZoom = function() {
                    origApplyZoom();
                    setTimeout(function() { self._checkRadialLazyLoad(); }, 50);
                };
            }

            /**
             * 检查径向布局懒加载：根据可视范围加载更多节点
             */
            _checkRadialLazyLoad() {
                if (!this._radialAllRelated || this._radialAllRelated.length === 0) return;
                if (this._radialLoadedCount >= this._radialAllRelated.length) return; // 已全部加载

                // 每次最多额外加载 BATCH_SIZE 个节点
                var BATCH_SIZE = 6;
                var toLoad = Math.min(BATCH_SIZE, this._radialAllRelated.length - this._radialLoadedCount);

                var added = false;
                for (var i = 0; i < toLoad; i++) {
                    var nextId = this._radialAllRelated[this._radialLoadedCount];
                    if (nextId && !this.visibleNodeIds.has(nextId)) {
                        this.visibleNodeIds.add(nextId);
                        added = true;
                    }
                    this._radialLoadedCount++;
                }

                if (added) {
                    this.renderGraph();
                }
            }

            // ===== 总关系图谱：分批懒加载 =====

            /**
             * 加载总关系图谱（从 gg_master_graph）
             * 分批加载：初始加载中心节点+直接关联，拖动画布时按需加载更多
             */
            async loadMasterGraph() {
                var raw = null;
                try { raw = await videoDB.loadGraphData('gg_master_graph'); } catch (e) {}
                if (!raw) {
                    alert('暂无保存的总关系图谱。\n请先在「生长线」中编辑并保存为总图谱。');
                    return;
                }
                try {
                    var data = raw;
                    var masterNodes = data.nodes || [];
                    var masterEdges = data.edges || [];
                    if (masterNodes.length === 0) {
                        alert('总关系图谱中没有节点');
                        return;
                    }

                    // 合并到当前图谱的 nodes/edges（不覆盖已有的自定义节点）
                    var existingNodeIds = new Set(this.nodes.map(function(n) { return n.id; }));
                    for (var i = 0; i < masterNodes.length; i++) {
                        if (!existingNodeIds.has(masterNodes[i].id)) {
                            this.nodes.push(masterNodes[i]);
                        } else {
                            // 更已有节点的位置
                            var exist = this.nodes.find(function(n) { return n.id === masterNodes[i].id; });
                            if (exist) {
                                exist.x = masterNodes[i].x;
                                exist.y = masterNodes[i].y;
                            }
                        }
                    }
                    var existingEdgeIds = new Set(this.edges.map(function(e) { return e.id; }));
                    for (var j = 0; j < masterEdges.length; j++) {
                        if (!existingEdgeIds.has(masterEdges[j].id)) {
                            this.edges.push(masterEdges[j]);
                        }
                    }

                    // 保存总图谱数据到实例，用于懒加载
                    this._masterNodes = masterNodes;
                    this._masterEdges = masterEdges;
                    this._masterLoadedIds = new Set();  // 已加载到画布显示的节点 id

                    // 选择中心节点：优先使用保存的 centerNodeIds，否则取关系最多的节点
                    var centerIds = (data.centerNodeIds && data.centerNodeIds.length > 0)
                        ? data.centerNodeIds
                        : this._selectCenterNodes(masterNodes, masterEdges, Math.min(3, masterNodes.length));

                    // 初始批次：加载中心节点 + 直接关联节点
                    this._masterInitialBatch(centerIds);

                    // 隐藏「在生长线中编辑」按钮（总图谱模式下不适用）
                    var editBtn = document.getElementById('edit-in-growth-btn');
                    if (editBtn) editBtn.style.display = 'none';

                    this.updateNodeList();
                    this.updateNodeSelects();
                    this.renderGraph();

                    // 绑定滚动/拖动事件以触发懒加载
                    this._bindMasterLazyLoad();

                    alert('总关系图谱已加载（共 ' + masterNodes.length + ' 节点）。\n初始显示中心区域，拖动画布可加载更多节点。');
                } catch (e) {
                    console.error('加载总关系图谱失败:', e);
                    alert('加载失败: ' + e.message);
                }
            }

            /**
             * 选择关系最密集的节点作为中心
             */
            _selectCenterNodes(nodes, edges, count) {
                // 计算每个节点的度数
                var degree = {};
                for (var i = 0; i < nodes.length; i++) {
                    degree[nodes[i].id] = 0;
                }
                for (var j = 0; j < edges.length; j++) {
                    degree[edges[j].source] = (degree[edges[j].source] || 0) + 1;
                    degree[edges[j].target] = (degree[edges[j].target] || 0) + 1;
                }
                // 排序取前 count 个
                var sorted = nodes.map(function(n) { return { id: n.id, deg: degree[n.id] || 0 }; });
                sorted.sort(function(a, b) { return b.deg - a.deg; });
                return sorted.slice(0, count).map(function(item) { return item.id; });
            }

            /**
             * 初始批次：加载中心节点 + 1 层关联节点
             */
            _masterInitialBatch(centerIds) {
                // 添加中心节点
                for (var i = 0; i < centerIds.length; i++) {
                    this._masterLoadedIds.add(centerIds[i]);
                }
                // 添加中心节点的直接关联
                for (var j = 0; j < this._masterEdges.length; j++) {
                    var e = this._masterEdges[j];
                    if (centerIds.indexOf(e.source) >= 0) {
                        this._masterLoadedIds.add(e.target);
                    } else if (centerIds.indexOf(e.target) >= 0) {
                        this._masterLoadedIds.add(e.source);
                    }
                }
                // 设置可见节点
                this.visibleNodeIds.clear();
                this._masterLoadedIds.forEach(function(id) {
                    this.visibleNodeIds.add(id);
                }.bind(this));
            }

            /**
             * 绑定画布滚动/拖动事件以触发懒加载
             */
            _bindMasterLazyLoad() {
                if (this._masterLazyLoadBound) return;
                this._masterLazyLoadBound = true;
                var self = this;
                // 监听容器的滚动和拖动结束
                this.container.addEventListener('scroll', function() {
                    self._checkMasterLazyLoad();
                });
                // 拖动节点或平移后也检查
                var origEndDrag = this.endDrag.bind(this);
                this.endDrag = function() {
                    origEndDrag();
                    self._checkMasterLazyLoad();
                };
            }

            /**
             * 检查是否需要懒加载更多节点
             * 根据当前画布可视范围，加载视口附近的节点
             */
            _checkMasterLazyLoad() {
                if (!this._masterNodes || this._masterNodes.length === 0) return;
                if (this._masterLoadedIds.size >= this._masterNodes.length) return; // 已全部加载

                var container = this.container;
                var scrollLeft = container.scrollLeft;
                var scrollTop = container.scrollTop;
                var viewWidth = container.clientWidth;
                var viewHeight = container.clientHeight;
                // 计算可视范围（世界坐标，考虑 zoom）
                var zoom = this.zoomLevel || 1;
                var viewMinX = scrollLeft / zoom;
                var viewMaxX = (scrollLeft + viewWidth) / zoom;
                var viewMinY = scrollTop / zoom;
                var viewMaxY = (scrollTop + viewHeight) / zoom;
                // 扩展范围，提前加载边缘附近
                var margin = 300;
                viewMinX -= margin; viewMaxX += margin;
                viewMinY -= margin; viewMaxY += margin;

                var added = false;
                for (var i = 0; i < this._masterNodes.length; i++) {
                    var n = this._masterNodes[i];
                    if (this._masterLoadedIds.has(n.id)) continue;
                    // 节点在可视范围内？
                    if (n.x >= viewMinX && n.x <= viewMaxX && n.y >= viewMinY && n.y <= viewMaxY) {
                        this._masterLoadedIds.add(n.id);
                        this.visibleNodeIds.add(n.id);
                        added = true;
                    }
                }

                if (added) {
                    this.renderGraph();
                }
            }

            // ===== 在生长线中编辑 =====

            /**
             * HTML 转义工具
             */
            escapeHtml(str) {
                if (!str) return '';
                return String(str)
                    .replace(/&/g, '&amp;')
                    .replace(/</g, '&lt;')
                    .replace(/>/g, '&gt;')
                    .replace(/"/g, '&quot;')
                    .replace(/'/g, '&#39;');
            }

            // ===== 点击连线标签编辑/删除关系 =====

            initEdgeEdit() {
                var modal = document.getElementById('edge-edit-modal');
                if (!modal) return;
                var self = this;
                // 关系类型下拉
                var typeSel = document.getElementById('edge-edit-type');
                if (typeSel) {
                    var html = '<option value="">（未分类）</option>';
                    EDGE_TYPES.forEach(function (t) {
                        html += '<option value="' + t.id + '">' + t.name + '</option>';
                    });
                    typeSel.innerHTML = html;
                }
                // 类型过滤器（工具栏）
                this.edgeTypeFilter = '';
                this._populateEdgeTypeFilter();
                var typeFilterSel = document.getElementById('edge-type-filter');
                if (typeFilterSel) {
                    typeFilterSel.addEventListener('change', function () {
                        self.edgeTypeFilter = this.value;
                        self.renderGraph();
                    });
                }
                var closeBtn = document.getElementById('edge-edit-close');
                var cancelBtn = document.getElementById('edge-edit-cancel');
                var saveBtn = document.getElementById('edge-edit-save');
                var deleteBtn = document.getElementById('edge-edit-delete');
                var inputEl = document.getElementById('edge-edit-label');

                function close() {
                    modal.style.display = 'none';
                    self._editingEdgeId = null;
                }

                if (closeBtn) closeBtn.addEventListener('click', close);
                if (cancelBtn) cancelBtn.addEventListener('click', close);
                modal.addEventListener('click', function (e) {
                    if (e.target === modal) close();
                });
                if (inputEl) inputEl.addEventListener('keydown', function (e) {
                    if (e.key === 'Enter') {
                        e.preventDefault();
                        if (saveBtn) saveBtn.click();
                    }
                });
                if (saveBtn) saveBtn.addEventListener('click', async function () {
                    if (!inputEl || !self._editingEdgeId) { close(); return; }
                    var edge = self.edges.find(function (e) { return e.id === self._editingEdgeId; });
                    if (!edge) { close(); return; }
                    var newLabel = inputEl.value.trim();
                    if (!newLabel) {
                        alert('关系标签不能为空');
                        return;
                    }
                    var before = self._beginEdit();
                    edge.label = newLabel;
                    edge.note = newLabel;
                    var typeSel = document.getElementById('edge-edit-type');
                    edge.type = (typeSel && typeSel.value) || '';
                    self._commitEdit('编辑关系', before);
                    self.saveGraph();
                    self.renderGraph();
                    if (self.currentCenterNodeId) self.renderNodeRelations(self.currentCenterNodeId);
                    close();
                });
                if (deleteBtn) deleteBtn.addEventListener('click', async function () {
                    if (!self._editingEdgeId) return;
                    var edge = self.edges.find(function (e) { return e.id === self._editingEdgeId; });
                    if (!confirm('确定要删除这条关系吗？' + (edge && edge.label ? ('\n' + edge.label) : ''))) return;
                    var before = self._beginEdit();
                    self.edges = self.edges.filter(function (e) { return e.id !== self._editingEdgeId; });
                    self._commitEdit('删除关系', before);
                    await self.saveGraph();
                    self.renderGraph();
                    if (self.currentCenterNodeId) self.renderNodeRelations(self.currentCenterNodeId);
                    close();
                });
            }

            openEdgeEdit(edgeId) {
                var modal = document.getElementById('edge-edit-modal');
                if (!modal) return;
                var edge = this.edges.find(function (e) { return e.id === edgeId; });
                if (!edge) return;
                this._editingEdgeId = edgeId;
                var sNode = this.nodes.find(n => n.id === edge.source);
                var tNode = this.nodes.find(n => n.id === edge.target);
                var info = document.getElementById('edge-edit-info');
                if (info) {
                    info.textContent = (sNode ? sNode.title : '?') + '  ↔  ' + (tNode ? tNode.title : '?');
                    info.title = info.textContent;
                }
                var input = document.getElementById('edge-edit-label');
                if (input) input.value = edge.label || '';
                var typeSel = document.getElementById('edge-edit-type');
                if (typeSel) typeSel.value = edge.type || '';
                modal.style.display = 'block';
                if (input) input.focus();
            }

            // ===== 关联路径查询（只读分析，所有用户可用；算法在 graph-tools.js） =====

            initPathQuery() {
                var self = this;
                var modal = document.getElementById('path-modal');
                if (!modal) return;

                function close() {
                    modal.style.display = 'none';
                    self.clearPathHighlight();
                }

                document.getElementById('graph-path-btn').addEventListener('click', function () {
                    self._populatePathSelects();
                    modal.style.display = 'block';
                });
                var closeBtn = document.getElementById('path-modal-close');
                if (closeBtn) closeBtn.addEventListener('click', close);
                modal.addEventListener('click', function (e) {
                    if (e.target === modal) close();
                });
                document.getElementById('path-find-btn').addEventListener('click', function () {
                    self.findRelationPath();
                });
                document.getElementById('path-clear-btn').addEventListener('click', function () {
                    self.clearPathHighlight();
                    var result = document.getElementById('path-result');
                    if (result) result.innerHTML = '';
                });
            }

            _populatePathSelects() {
                var nodes = this.getFilteredNodes().slice().sort(function (a, b) {
                    return String(a.title || '').localeCompare(String(b.title || ''), 'zh');
                });
                var srcSel = document.getElementById('path-source');
                var tgtSel = document.getElementById('path-target');
                if (!srcSel || !tgtSel) return;
                var prevSrc = srcSel.value, prevTgt = tgtSel.value;
                var html = '<option value="">请选择节点</option>';
                var self = this;
                nodes.forEach(function (n) {
                    html += '<option value="' + self.escapeHtml(n.id) + '">' + self.escapeHtml(n.title || n.id) + (n.type === 'article' ? '（文章）' : '') + '</option>';
                });
                srcSel.innerHTML = html;
                tgtSel.innerHTML = html;
                if (prevSrc) srcSel.value = prevSrc;
                if (prevTgt) tgtSel.value = prevTgt;
                if (this.currentCenterNodeId && !prevSrc) srcSel.value = this.currentCenterNodeId;
            }

            findRelationPath() {
                var srcSel = document.getElementById('path-source');
                var tgtSel = document.getElementById('path-target');
                var resultEl = document.getElementById('path-result');
                if (!srcSel || !tgtSel || !resultEl) return;
                var sourceId = srcSel.value, targetId = tgtSel.value;
                if (!sourceId || !targetId) {
                    resultEl.innerHTML = '<span style="color:var(--text-muted);">请先选择起点和终点节点</span>';
                    return;
                }
                if (sourceId === targetId) {
                    resultEl.innerHTML = '<span style="color:var(--text-muted);">起点与终点不能相同</span>';
                    return;
                }
                this.clearPathHighlight();
                var found = (typeof KBGraphTools !== 'undefined')
                    ? KBGraphTools.shortestPath(this.nodes, this.edges, sourceId, targetId) : null;
                if (!found) {
                    resultEl.innerHTML = '<span style="color:var(--danger-color,#ef4444);">这两个节点之间没有可连通的关联路径</span>';
                    return;
                }
                var self = this;
                var nodeMap = {};
                this.nodes.forEach(function (n) { nodeMap[n.id] = n; });
                var edgeMap = {};
                this.edges.forEach(function (e) { edgeMap[e.id] = e; });

                // 自动显示路径上的节点：不在可见集合的按路径顺序排布到起点附近
                var anchor = nodeMap[found.path[0]] || { x: 1500, y: 1000 };
                var newlyShown = 0;
                found.path.forEach(function (pid, pi) {
                    if (!self.visibleNodeIds.has(pid)) {
                        self.visibleNodeIds.add(pid);
                        newlyShown++;
                        var n = nodeMap[pid];
                        if (n && (n.x === undefined || n.x === null)) {
                            n.x = (anchor.x || 1500) + 320 + pi * 260;
                            n.y = (anchor.y || 1000) + (pi % 2 === 0 ? -120 : 120);
                        }
                    }
                });
                if (newlyShown > 0) this.renderGraph();

                // 高亮路径节点与连线
                found.path.forEach(function (id) {
                    var el = self.graphContent.querySelector('.node[data-node-id="' + id + '"]');
                    if (el) el.classList.add('path-highlight-node');
                });
                found.edgeIds.forEach(function (id) {
                    var el = self.graphContent.querySelector('.edge[data-edge-id="' + id + '"]');
                    if (el) el.classList.add('path-highlight-edge');
                });

                var steps = '';
                for (var i = 0; i < found.path.length; i++) {
                    var nid = found.path[i];
                    var node = nodeMap[nid];
                    steps += '<strong>' + this.escapeHtml(node ? (node.title || nid) : nid) + '</strong>';
                    if (i < found.path.length - 1) {
                        var edgeId = found.edgeIds[i];
                        var edge = edgeId ? edgeMap[edgeId] : null;
                        steps += ' <span style="color:var(--text-muted);">—' + this.escapeHtml((edge && (edge.label || '')) || '关联') + '→</span> ';
                    }
                }
                resultEl.innerHTML = '<div>最短关联路径（' + (found.path.length - 1) + ' 步）：</div>' +
                    '<div style="margin-top:6px;">' + steps + '</div>' +
                    '<div style="margin-top:6px;font-size:12px;color:var(--text-muted);">已在画布中高亮显示（琥珀色）' +
                    (newlyShown > 0 ? '，并自动显示了 ' + newlyShown + ' 个路径节点' : '') + '</div>';
            }

            clearPathHighlight() {
                if (!this.graphContent) return;
                var self = this;
                this.graphContent.querySelectorAll('.path-highlight-node').forEach(function (el) {
                    el.classList.remove('path-highlight-node');
                });
                this.graphContent.querySelectorAll('.path-highlight-edge').forEach(function (el) {
                    el.classList.remove('path-highlight-edge');
                });
            }

            // ===== 图谱分析（PageRank / 社区聚类，只读；算法在 graph-tools.js） =====

            initAnalysis() {
                var self = this;
                var modal = document.getElementById('analysis-modal');
                if (!modal) return;
                this._communityPalette = ['#6366f1', '#22c55e', '#f59e0b', '#ef4444', '#8b5cf6', '#ec4899', '#06b6d4', '#84cc16',
                    '#0ea5e9', '#f97316', '#14b8a6', '#a855f7', '#eab308', '#fb7185', '#4ade80', '#38bdf8'];
                document.getElementById('graph-analysis-btn').addEventListener('click', function () {
                    self.renderPageRankList();
                    self.renderCommunityList();
                    modal.style.display = 'block';
                });
                var closeBtn = document.getElementById('analysis-modal-close');
                if (closeBtn) closeBtn.addEventListener('click', function () {
                    modal.style.display = 'none';
                    self.clearPathHighlight();
                });
                modal.addEventListener('click', function (e) {
                    if (e.target === modal) { modal.style.display = 'none'; self.clearPathHighlight(); }
                });
                var colorBtn = document.getElementById('community-color-btn');
                if (colorBtn) colorBtn.addEventListener('click', function () { self.applyCommunityColors(); });
                var clearBtn = document.getElementById('community-clear-btn');
                if (clearBtn) clearBtn.addEventListener('click', function () { self.clearCommunityColors(); });
            }

            renderPageRankList() {
                var listEl = document.getElementById('analysis-pagerank-list');
                if (!listEl) return;
                if (typeof KBGraphTools === 'undefined') return;
                var self = this;
                var nodes = this.getFilteredNodes();
                var edges = this.getFilteredEdges();
                if (nodes.length === 0) {
                    listEl.innerHTML = '<div style="font-size:12px;color:var(--text-muted);padding:8px 0;">当前图谱为空</div>';
                    return;
                }
                var ranks = KBGraphTools.pageRank(nodes, edges);
                var degrees = {};
                KBGraphTools.degreeCentrality(nodes, edges).forEach(function (d) { degrees[d.id] = d.degree; });
                var nodeMap = {};
                nodes.forEach(function (n) { nodeMap[n.id] = n; });

                listEl.innerHTML = '';
                var top = ranks.slice(0, 15);
                top.forEach(function (r, i) {
                    var n = nodeMap[r.id];
                    var row = document.createElement('div');
                    row.style.cssText = 'display:flex;align-items:center;gap:8px;padding:5px 8px;margin-bottom:3px;border-radius:5px;cursor:pointer;font-size:12px;background:var(--bg-secondary,rgba(255,255,255,0.03));';
                    row.innerHTML = '<span style="width:22px;color:var(--text-muted);font-weight:600;">' + (i + 1) + '</span>' +
                        '<span style="flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">' + self.escapeHtml(n ? (n.title || r.id) : r.id) + '</span>' +
                        '<span style="color:var(--text-muted);">关联 ' + (degrees[r.id] || 0) + '</span>' +
                        '<span style="font-weight:600;color:#f59e0b;">' + r.score.toFixed(4) + '</span>';
                    row.addEventListener('click', function () {
                        self.clearPathHighlight();
                        var el = self.graphContent.querySelector('.node[data-node-id="' + r.id + '"]');
                        if (el) {
                            el.classList.add('path-highlight-node');
                            el.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'center' });
                        }
                    });
                    listEl.appendChild(row);
                });
            }

            renderCommunityList() {
                var listEl = document.getElementById('analysis-community-list');
                if (!listEl) return;
                if (typeof KBGraphTools === 'undefined') return;
                var self = this;
                var nodes = this.getFilteredNodes();
                var edges = this.getFilteredEdges();
                if (nodes.length === 0) {
                    listEl.innerHTML = '<div style="font-size:12px;color:var(--text-muted);padding:8px 0;">当前图谱为空</div>';
                    return;
                }
                this._communityMap = KBGraphTools.labelPropagation(nodes, edges);
                // 按社区聚合
                var groups = {};
                nodes.forEach(function (n) {
                    var c = self._communityMap[n.id];
                    if (!groups[c]) groups[c] = [];
                    groups[c].push(n);
                });
                // 仅保留 2 人以上的社区展示（单节点社区无意义），按规模排序
                var keys = Object.keys(groups).filter(function (k) { return groups[k].length >= 2; })
                    .sort(function (a, b) { return groups[b].length - groups[a].length; });
                var isolated = nodes.length - keys.reduce(function (s, k) { return s + groups[k].length; }, 0);

                listEl.innerHTML = '';
                keys.forEach(function (k, idx) {
                    var members = groups[k];
                    var color = self._communityPalette[idx % self._communityPalette.length];
                    var row = document.createElement('div');
                    row.style.cssText = 'display:flex;align-items:center;gap:8px;padding:5px 8px;margin-bottom:3px;border-radius:5px;font-size:12px;background:var(--bg-secondary,rgba(255,255,255,0.03));';
                    var titles = members.slice(0, 5).map(function (m) { return m.title || m.id; }).join('、') + (members.length > 5 ? ' 等' : '');
                    row.innerHTML = '<span style="width:12px;height:12px;border-radius:3px;background:' + color + ';flex-shrink:0;"></span>' +
                        '<span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="' + self.escapeHtml(titles) + '">' + self.escapeHtml(titles) + '</span>' +
                        '<span style="color:var(--text-muted);">' + members.length + ' 条</span>';
                    listEl.appendChild(row);
                });
                if (keys.length === 0) {
                    listEl.innerHTML = '<div style="font-size:12px;color:var(--text-muted);padding:8px 0;">没有发现含 2 条以上内容的社区（关联太少）</div>';
                } else if (isolated > 0) {
                    var note = document.createElement('div');
                    note.style.cssText = 'font-size:11px;color:var(--text-muted);padding:4px 2px;';
                    note.textContent = '另有 ' + isolated + ' 条内容未归入任何社区（孤立节点）';
                    listEl.appendChild(note);
                }
            }

            applyCommunityColors() {
                if (!this._communityMap || !this.graphContent) return;
                var self = this;
                var colorIdx = {};
                // 与 renderCommunityList 的展示顺序保持一致：按社区规模重排编号
                var groups = {};
                this.getFilteredNodes().forEach(function (n) {
                    var c = self._communityMap[n.id];
                    if (!groups[c]) groups[c] = [];
                    groups[c].push(n.id);
                });
                Object.keys(groups).sort(function (a, b) { return groups[b].length - groups[a].length; })
                    .forEach(function (k, idx) {
                        if (groups[k].length < 2) return;
                        groups[k].forEach(function (id) { colorIdx[id] = idx; });
                    });
                this.clearCommunityColors();
                Object.keys(colorIdx).forEach(function (id) {
                    var el = self.graphContent.querySelector('.node[data-node-id="' + id + '"]');
                    if (el) {
                        el.style.boxShadow = '0 0 0 3px ' + self._communityPalette[colorIdx[id] % self._communityPalette.length];
                        el.classList.add('community-colored');
                    }
                });
            }

            clearCommunityColors() {
                if (!this.graphContent) return;
                this.graphContent.querySelectorAll('.community-colored').forEach(function (el) {
                    el.style.boxShadow = '';
                    el.classList.remove('community-colored');
                });
            }

            // ===== 撤销/重做（结构化快照栈，覆盖关系增删改/采纳丢弃/节点删除） =====

            initUndoRedo() {
                this._undoStack = [];
                this._redoStack = [];
                var self = this;
                var undoBtn = document.getElementById('undo-btn');
                var redoBtn = document.getElementById('redo-btn');
                if (undoBtn) undoBtn.addEventListener('click', function () { self.undo(); });
                if (redoBtn) redoBtn.addEventListener('click', function () { self.redo(); });
                document.addEventListener('keydown', function (e) {
                    if (!(e.ctrlKey || e.metaKey)) return;
                    var key = (e.key || '').toLowerCase();
                    if (key === 'z' && !e.shiftKey) {
                        e.preventDefault();
                        self.undo();
                    } else if ((key === 'z' && e.shiftKey) || key === 'y') {
                        e.preventDefault();
                        self.redo();
                    }
                });
                this._updateUndoRedoUI();
            }

            _captureGraphState() {
                return {
                    nodes: JSON.parse(JSON.stringify(this.nodes)),
                    edges: JSON.parse(JSON.stringify(this.edges))
                };
            }

            /** 结构性修改前调用：捕获快照 */
            _beginEdit() {
                return this._captureGraphState();
            }

            /** 结构性修改完成后调用：与修改前快照配对入栈 */
            _commitEdit(label, before) {
                this._undoStack.push({ label: label, before: before, after: this._captureGraphState() });
                if (this._undoStack.length > 50) this._undoStack.shift();
                this._redoStack = [];
                this._updateUndoRedoUI();
            }

            _applyGraphState(state) {
                this.nodes = JSON.parse(JSON.stringify(state.nodes));
                this.edges = JSON.parse(JSON.stringify(state.edges));
                // 清理指向已不存在节点的可见标记
                var ids = {};
                this.nodes.forEach(function (n) { ids[n.id] = true; });
                this.visibleNodeIds = new Set(Array.from(this.visibleNodeIds).filter(function (id) { return ids[id]; }));
                this.saveGraph();
                this.updateNodeList();
                this.updateNodeSelects();
                this.renderGraph();
                if (this.currentCenterNodeId && ids[this.currentCenterNodeId]) {
                    this.renderNodeRelations(this.currentCenterNodeId);
                } else {
                    this.currentCenterNodeId = null;
                    this.renderNodeRelations(null);
                }
                this._updateScanCandidateBar();
            }

            undo() {
                var item = this._undoStack.pop();
                if (!item) return;
                this._applyGraphState(item.before);
                this._redoStack.push(item);
                this._updateUndoRedoUI();
            }

            redo() {
                var item = this._redoStack.pop();
                if (!item) return;
                this._applyGraphState(item.after);
                this._undoStack.push(item);
                this._updateUndoRedoUI();
            }

            _updateUndoRedoUI() {
                var undoBtn = document.getElementById('undo-btn');
                var redoBtn = document.getElementById('redo-btn');
                if (undoBtn) undoBtn.disabled = this._undoStack.length === 0;
                if (redoBtn) redoBtn.disabled = this._redoStack.length === 0;
            }

            // ===== 多选批量（可用节点列表 Ctrl+点击） =====

            initBatchMultiSelect() {
                this._multiSelectedIds = new Set();
                var self = this;
                var exitBtn = document.getElementById('batch-exit-btn');
                if (exitBtn) exitBtn.addEventListener('click', function () { self.clearMultiSelect(); });
                var tagBtn = document.getElementById('batch-tag-btn');
                if (tagBtn) tagBtn.addEventListener('click', function () { self.batchAddTags(); });
                var hideBtn = document.getElementById('batch-hide-btn');
                if (hideBtn) hideBtn.addEventListener('click', function () { self.batchHideFromGraph(); });

                // 画布多选：Ctrl+拖拽框选 / Shift+点击节点切换
                if (this.container) {
                    this.container.addEventListener('mousedown', function (e) {
                        if (!e.ctrlKey || e.button !== 0) return;
                        if (e.target.closest('.node') || e.target.closest('button') || e.target.closest('#minimap-wrap')) return;
                        self._startRubberSelect(e);
                    });
                    this.container.addEventListener('click', function (e) {
                        if (!e.shiftKey) return;
                        var nodeEl = e.target.closest('.node');
                        if (!nodeEl || !nodeEl.dataset.nodeId) return;
                        e.stopPropagation();
                        e.preventDefault();
                        self._toggleMultiSelect(nodeEl.dataset.nodeId, nodeEl);
                    }, true);
                }
                document.addEventListener('keydown', function (e) {
                    if (e.key === 'Escape' && self._multiSelectedIds && self._multiSelectedIds.size > 0) {
                        self.clearMultiSelect();
                    }
                });
            }

            /** Ctrl+拖拽框选：在 graphContent 坐标系内画选区，抬起时命中节点 */
            _startRubberSelect(e) {
                var self = this;
                var rect = this.graphContent.getBoundingClientRect();
                var zoom = this.zoomLevel || 1;
                var startX = (e.clientX - rect.left) / zoom;
                var startY = (e.clientY - rect.top) / zoom;
                var overlay = document.createElement('div');
                overlay.className = 'rubber-select';
                this.graphContent.appendChild(overlay);
                var moved = false;

                function onMove(ev) {
                    moved = true;
                    var curX = (ev.clientX - rect.left) / zoom;
                    var curY = (ev.clientY - rect.top) / zoom;
                    var left = Math.min(startX, curX);
                    var top = Math.min(startY, curY);
                    var w = Math.abs(curX - startX);
                    var h = Math.abs(curY - startY);
                    overlay.style.left = left + 'px';
                    overlay.style.top = top + 'px';
                    overlay.style.width = w + 'px';
                    overlay.style.height = h + 'px';
                    overlay._rect = { left: left, top: top, right: left + w, bottom: top + h };
                }
                function onUp() {
                    window.removeEventListener('mousemove', onMove);
                    window.removeEventListener('mouseup', onUp);
                    var r = overlay._rect;
                    overlay.remove();
                    if (!moved || !r) return;
                    self.graphContent.querySelectorAll('.node').forEach(function (el) {
                        var id = el.dataset.nodeId;
                        if (!id || self._multiSelectedIds.has(id)) return;
                        var x = el.offsetLeft, y = el.offsetTop;
                        var w2 = el.offsetWidth, h2 = el.offsetHeight;
                        var hit = !(x + w2 < r.left || x > r.right || y + h2 < r.top || y > r.bottom);
                        if (hit) {
                            self._multiSelectedIds.add(id);
                            el.classList.add('multi-selected');
                        }
                    });
                    self._updateMultiSelectUI();
                }
                window.addEventListener('mousemove', onMove);
                window.addEventListener('mouseup', onUp);
                e.preventDefault();
            }

            clearMultiSelect() {
                this._multiSelectedIds = new Set();
                if (this.graphContent) {
                    this.graphContent.querySelectorAll('.node.multi-selected').forEach(function (el) {
                        el.classList.remove('multi-selected');
                    });
                }
                this._updateMultiSelectUI();
            }

            _toggleMultiSelect(nodeId, itemEl) {
                if (this._multiSelectedIds.has(nodeId)) {
                    this._multiSelectedIds.delete(nodeId);
                    itemEl.classList.remove('multi-selected');
                } else {
                    this._multiSelectedIds.add(nodeId);
                    itemEl.classList.add('multi-selected');
                }
                this._updateMultiSelectUI();
            }

            _updateMultiSelectUI() {
                var bar = document.getElementById('batch-bar');
                var countEl = document.getElementById('batch-count');
                var count = this._multiSelectedIds ? this._multiSelectedIds.size : 0;
                if (countEl) countEl.textContent = count;
                if (bar) bar.style.display = count > 0 ? 'flex' : 'none';
            }

            batchAddTags() {
                if (!this._multiSelectedIds || this._multiSelectedIds.size === 0) return;
                var input = prompt('为选中的 ' + this._multiSelectedIds.size + ' 个节点添加关键词（多个用逗号分隔）：');
                if (!input) return;
                var newTags = input.split(/[,，、\s]+/).map(function (t) { return t.trim(); }).filter(function (t) { return t; });
                if (newTags.length === 0) return;
                var self = this;
                var idList = Array.from(this._multiSelectedIds);
                var done = 0;
                var next = function () {
                    if (done >= idList.length) {
                        self._showBatchDone('已为 ' + idList.length + ' 个节点添加关键词');
                        return;
                    }
                    var id = idList[done++];
                    var node = self.nodes.find(function (n) { return n.id === id; });
                    if (!node) { next(); return; }
                    var existing = Array.isArray(node.tags) ? node.tags.slice() : [];
                    var merged = existing.slice();
                    newTags.forEach(function (t) { if (merged.indexOf(t) < 0) merged.push(t); });
                    if (merged.length === existing.length) { next(); return; }
                    if (typeof coreService !== 'undefined' && coreService) {
                        coreService.updateVideo(id, { tags: merged }).then(function () {
                            node.tags = merged;
                            next();
                        }).catch(function (e) {
                            console.warn('批量打标签失败:', id, e);
                            next();
                        });
                    } else {
                        node.tags = merged;
                        next();
                    }
                };
                next();
            }

            _showBatchDone(msg) {
                this.clearMultiSelect();
                this.updateNodeList();
                alert(msg);
            }

            batchHideFromGraph() {
                if (!this._multiSelectedIds || this._multiSelectedIds.size === 0) return;
                var self = this;
                this._multiSelectedIds.forEach(function (id) { self.visibleNodeIds.delete(id); });
                this.clearMultiSelect();
                this.renderGraph();
            }

            // ===== 力导向整理布局（静态迭代，算法在 graph-tools.js） =====

            initRelayout() {
                var self = this;
                var btn = document.getElementById('graph-relayout-btn');
                if (!btn) return;
                btn.addEventListener('click', function () {
                    if (typeof KBGraphTools === 'undefined') return;
                    var nodes = self.getFilteredNodes();
                    if (nodes.length < 3) {
                        alert('当前模式下节点太少，无需整理布局');
                        return;
                    }
                    if (!confirm('将按关联关系自动整理当前模式（' + (self.graphMode === 'article' ? '文章' : '视频') + '）的节点位置，手动摆放的位置会被覆盖。\n整理后需点击「保存图谱」才会持久化。是否继续？')) {
                        return;
                    }
                    var beforeState = this._beginEdit();
                    var positions = KBGraphTools.forceLayout(nodes, self.getFilteredEdges(), {
                        centerX: 1500,
                        centerY: 1000
                    });
                    Object.keys(positions).forEach(function (id) {
                        var node = self.nodes.find(function (n) { return n.id === id; });
                        if (node) {
                            node.x = positions[id].x;
                            node.y = positions[id].y;
                        }
                    });
                    self._commitEdit('整理布局', beforeState);
                    self.clearPathHighlight();
                    self.clearCommunityColors();
                    self.renderGraph();
                });
            }

            // ===== 导出互操作（算法/序列化在 graph-tools.js） =====

            initExportGraph() {
                var self = this;
                var modal = document.getElementById('export-graph-modal');
                if (!modal) return;
                document.getElementById('export-graph-btn').addEventListener('click', function () {
                    modal.style.display = 'block';
                });
                var closeBtn = document.getElementById('export-graph-close');
                if (closeBtn) closeBtn.addEventListener('click', function () { modal.style.display = 'none'; });
                modal.addEventListener('click', function (e) {
                    if (e.target === modal) modal.style.display = 'none';
                });
                modal.querySelectorAll('button[data-export-format]').forEach(function (btn) {
                    btn.addEventListener('click', function () {
                        self._exportGraphAs(btn.getAttribute('data-export-format'));
                    });
                });
            }

            _exportGraphAs(format) {
                if (typeof KBGraphTools === 'undefined') return;
                var nodes = this.getFilteredNodes();
                var edges = this.getFilteredEdges();
                if (nodes.length === 0) {
                    alert('当前模式图谱为空，没有可导出的内容');
                    return;
                }
                var content = '', ext = '.txt', mime = 'text/plain';
                try {
                    if (format === 'graphml') { content = KBGraphTools.toGraphML(nodes, edges); ext = '.graphml'; mime = 'application/xml'; }
                    else if (format === 'gexf') { content = KBGraphTools.toGEXF(nodes, edges); ext = '.gexf'; mime = 'application/xml'; }
                    else if (format === 'dot') { content = KBGraphTools.toDOT(nodes, edges); ext = '.dot'; mime = 'text/vnd.graphviz'; }
                    else if (format === 'canvas') { content = KBGraphTools.toObsidianCanvas(nodes, edges); ext = '.canvas'; mime = 'application/json'; }
                    else return;
                } catch (e) {
                    alert('序列化失败：' + e.message);
                    return;
                }
                var stamp = new Date().toISOString().slice(0, 10);
                var blob = new Blob([content], { type: mime + ';charset=utf-8' });
                var url = URL.createObjectURL(blob);
                var a = document.createElement('a');
                a.href = url;
                a.download = 'relations-' + this.graphMode + '-' + stamp + ext;
                a.click();
                setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
                var modal = document.getElementById('export-graph-modal');
                if (modal) modal.style.display = 'none';
            }

            // ===== 导入互操作（GraphML / GEXF / Obsidian Canvas；解析在 graph-tools.js） =====

            initImportGraph() {
                var btn = document.getElementById('import-graph-btn');
                if (!btn) return;
                if (this.isDeveloper) btn.style.display = 'inline-block';
                var self = this;
                var modal = document.getElementById('import-graph-modal');
                btn.addEventListener('click', function () {
                    self._pendingImport = null;
                    document.getElementById('import-graph-file').value = '';
                    var preview = document.getElementById('import-graph-preview');
                    preview.style.display = 'none';
                    preview.innerHTML = '';
                    document.getElementById('import-graph-confirm').disabled = true;
                    modal.style.display = 'block';
                });
                var closeBtn = document.getElementById('import-graph-close');
                if (closeBtn) closeBtn.addEventListener('click', function () { modal.style.display = 'none'; });
                var cancelBtn = document.getElementById('import-graph-cancel');
                if (cancelBtn) cancelBtn.addEventListener('click', function () { modal.style.display = 'none'; });
                modal.addEventListener('click', function (e) {
                    if (e.target === modal) modal.style.display = 'none';
                });
                document.getElementById('import-graph-file').addEventListener('change', function () {
                    self._handleImportFile(this.files && this.files[0]);
                });
                document.getElementById('import-graph-confirm').addEventListener('click', function () {
                    self._confirmGraphImport();
                });
            }

            async _handleImportFile(file) {
                if (!file) return;
                var self = this;
                var preview = document.getElementById('import-graph-preview');
                var confirmBtn = document.getElementById('import-graph-confirm');
                var text;
                try {
                    text = await file.text();
                } catch (e) {
                    preview.style.display = 'block';
                    preview.innerHTML = '<span style="color:#ef4444;">读取文件失败：' + this.escapeHtml(e.message) + '</span>';
                    return;
                }
                var parsed = null, errMsg = null;
                try {
                    parsed = (typeof KBGraphTools !== 'undefined') ? KBGraphTools.parseGraphFile(text) : null;
                } catch (e) {
                    errMsg = e.message;
                }
                if (!parsed || (parsed.nodes.length === 0 && parsed.edges.length === 0)) {
                    preview.style.display = 'block';
                    preview.innerHTML = '<span style="color:#ef4444;">解析失败或内容为空' + (errMsg ? '：' + this.escapeHtml(errMsg) : '') + '。请确认文件为 GraphML / GEXF / Obsidian Canvas 格式。</span>';
                    this._pendingImport = null;
                    confirmBtn.disabled = true;
                    return;
                }
                this._pendingImport = parsed;
                var samples = parsed.edges.slice(0, 6).map(function (e) {
                    return '<div style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">' +
                        self.escapeHtml(e.source + ' → ' + e.target + (e.label ? '（' + e.label + '）' : '')) + '</div>';
                }).join('');
                preview.style.display = 'block';
                preview.innerHTML = '<div>识别到 <strong>' + parsed.nodes.length + '</strong> 个节点、<strong>' + parsed.edges.length + '</strong> 条关系。' +
                    (parsed.edges.length > 6 ? '（仅显示前 6 条）' : '') + '</div>' + samples;
                confirmBtn.disabled = false;
            }

            _confirmGraphImport() {
                if (!this._pendingImport) return;
                var data = this._pendingImport;
                var beforeState = this._beginEdit();

                // 新节点 → 自定义节点（已有 id 跳过，保留本地数据）
                var currentIds = {};
                this.nodes.forEach(function (n) { currentIds[n.id] = n; });
                var grid = 0;
                var self = this;
                data.nodes.forEach(function (n) {
                    if (currentIds[n.id]) return;
                    var node = {
                        id: n.id,
                        title: n.title || n.id,
                        type: n.type || 'video',
                        url: n.url || '',
                        desc: n.desc || '',
                        tags: n.tags || [],
                        x: 200 + (grid % 5) * 220,
                        y: 200 + Math.floor(grid / 5) * 160,
                        isCustom: true
                    };
                    grid++;
                    this.nodes.push(node);
                    currentIds[n.id] = node;
                }, this);

                // 关系去重合并（两端必须存在于节点表）
                var existingPairs = {};
                this.edges.forEach(function (e) {
                    existingPairs[e.source + '|' + e.target] = true;
                    existingPairs[e.target + '|' + e.source] = true;
                });
                var added = 0;
                var now = Date.now();
                data.edges.forEach(function (e, i) {
                    if (!currentIds[e.source] || !currentIds[e.target]) return;
                    var k1 = e.source + '|' + e.target;
                    var k2 = e.target + '|' + e.source;
                    if (existingPairs[k1] || existingPairs[k2]) return;
                    this.edges.push({
                        id: 'edge_imp_' + now + '_' + i,
                        source: e.source,
                        target: e.target,
                        label: e.label || ''
                    });
                    existingPairs[k1] = true;
                    existingPairs[k2] = true;
                    added++;
                }, this);

                this._commitEdit('导入图谱', beforeState);
                this.saveGraph().catch(function () {});
                this.updateNodeList();
                this.updateNodeSelects();
                this.renderGraph();
                this._pendingImport = null;
                var modal = document.getElementById('import-graph-modal');
                if (modal) modal.style.display = 'none';
                alert('导入完成：新增 ' + grid + ' 个自定义节点、' + added + ' 条关系（可通过「撤销」回退）');
            }

            // ===== 语义相似（实验，仅开发者；默认关闭、手动触发、失败降级） =====

            initSemanticScan() {
                var btn = document.getElementById('semantic-scan-btn');
                if (!btn) return;
                if (this.isDeveloper) btn.style.display = 'inline-block';
                btn.addEventListener('click', () => this.runSemanticScan());
                var clearBtn = document.getElementById('semantic-clear-btn');
                if (clearBtn) {
                    if (this.isDeveloper) clearBtn.style.display = 'inline-block';
                    clearBtn.addEventListener('click', async () => {
                        if (typeof kbMetaDB === 'undefined') { alert('元数据库未加载'); return; }
                        var count = await kbMetaDB.vectorCount();
                        if (!confirm('清空本地语义向量缓存（当前 ' + count + ' 条）？清空后下次语义分析需要重新编码。')) return;
                        var ok = await kbMetaDB.vectorClear();
                        alert(ok ? '语义缓存已清空（' + count + ' 条）' : '清空失败，请重试');
                    });
                }
            }

            async runSemanticScan() {
                var btn = document.getElementById('semantic-scan-btn');
                if (typeof KBSemantic === 'undefined') {
                    alert('语义模块未加载');
                    return;
                }
                if (!this.currentCenterNodeId) {
                    alert('请先点击左侧节点查看其关系图谱，再进行语义分析');
                    return;
                }
                var centerNode = this.nodes.find(n => n.id === this.currentCenterNodeId);
                if (!centerNode) return;
                var targets = this.getFilteredNodes().filter(n => n.id !== centerNode.id && ((n.title || '') + (n.desc || '')).trim());
                if (targets.length === 0) {
                    alert('当前模式下没有可比较的其他节点');
                    return;
                }
                if (!confirm('语义相似为实验功能：\n· 首次使用需联网下载模型（约 30MB，之后浏览器缓存）\n· 编码在本地进行，节点较多时可能需要一点时间\n· 只分析「' + (centerNode.title || '当前节点') + '」与其他 ' + targets.length + ' 个节点的相似度\n\n是否继续？')) {
                    return;
                }
                var thRaw = prompt('相似度阈值（0.3~0.9，越高越严格；默认 0.5）：', '0.5');
                if (thRaw === null) return;
                var threshold = parseFloat(thRaw);
                if (!isFinite(threshold)) threshold = 0.5;
                threshold = Math.max(0.3, Math.min(0.9, threshold));

                var originText = btn ? btn.textContent : '';
                var setProgress = function (text) { if (btn) btn.textContent = text; };
                setProgress('加载模型…');
                var t0 = (window.performance && performance.now) ? performance.now() : Date.now();
                try {
                    var items = [centerNode].concat(targets).map(function (n) {
                        return { id: n.id, text: ((n.title || '') + ' ' + (n.desc || '')).slice(0, 300) };
                    });
                    var vecMap = await KBSemantic.buildVectors(items, function (done, total) {
                        setProgress('编码中 ' + done + '/' + total);
                    });
                    var elapsed = Math.round(((window.performance && performance.now ? performance.now() : Date.now()) - t0) / 100) / 10;
                    var centerVec = vecMap[centerNode.id];
                    if (!centerVec) throw new Error('当前节点编码失败');
                    var others = targets.map(function (n) { return { id: n.id, vec: vecMap[n.id] }; });
                    var similar = KBSemantic.rankSimilar(centerVec, others, threshold, 50);

                    var existingPairs = {};
                    this.edges.forEach(function (e) {
                        existingPairs[e.source + '|' + e.target] = true;
                        existingPairs[e.target + '|' + e.source] = true;
                    });
                    var now = Date.now();
                    var added = 0;
                    var newlyVisible = [];
                    this._scanAddedVisibleIds = [];
                    for (var i = 0; i < similar.length; i++) {
                        var hit = similar[i];
                        if (existingPairs[centerNode.id + '|' + hit.id]) continue;
                        this.edges.push({
                            id: 'edge_sema_' + now + '_' + i,
                            source: centerNode.id,
                            target: hit.id,
                            label: '语义相似 · 权重' + (Math.round(hit.score * 10) / 10),
                            _candidate: true,
                            _scanMeta: {
                                scannedAt: now,
                                source: 'semantic',
                                score: Math.round(hit.score * 100) / 100,
                                centerNodeId: centerNode.id,
                                commonTags: [],
                                commonWords: []
                            }
                        });
                        if (!this.visibleNodeIds.has(hit.id)) {
                            this.visibleNodeIds.add(hit.id);
                            this._scanAddedVisibleIds.push(hit.id);
                            newlyVisible.push(hit.id);
                        }
                        added++;
                    }
                    for (var k = 0; k < newlyVisible.length; k++) {
                        var nv = this.nodes.find(n => n.id === newlyVisible[k]);
                        if (nv) {
                            var angle = (k / Math.max(1, newlyVisible.length)) * Math.PI * 2;
                            nv.x = centerNode.x + Math.cos(angle) * 650;
                            nv.y = centerNode.y + Math.sin(angle) * 650;
                        }
                    }
                    this.renderGraph();
                    this.renderNodeRelations(centerNode.id);
                    this._updateScanCandidateBar();
                    var infoEl = document.getElementById('scan-result-info');
                    if (infoEl) {
                        infoEl.textContent = '阈值 ' + threshold + ' · 编码与检索耗时 ' + elapsed + ' 秒（模型 ' + KBSemantic.modelName + '）';
                    }
                    if (added > 0) {
                        this.openScanResultModal();
                    } else {
                        alert('未发现语义相似的新候选（阈值 ' + threshold + '，或关系已存在）\n本次编码与检索耗时 ' + elapsed + ' 秒（结果已缓存，下次更快）');
                    }
                } catch (e) {
                    console.error('[语义相似] 失败:', e);
                    alert('语义分析失败：' + (e && e.message ? e.message : e) + '\n（需要联网下载模型或浏览器支持 WebAssembly；功能可正常关闭不使用）');
                } finally {
                    setProgress(originText);
                }
            }

            // ===== 图谱快照（IndexedDB KBMetaDB，仅开发者） =====

            initSnapshots() {
                var btn = document.getElementById('snapshot-btn');
                if (!btn) return;
                if (this.isDeveloper) btn.style.display = 'inline-block';
                var self = this;
                var modal = document.getElementById('snapshot-modal');
                btn.addEventListener('click', function () {
                    if (typeof kbMetaDB === 'undefined') { alert('元数据库未加载'); return; }
                    if (modal) modal.style.display = 'block';
                    self.renderSnapshotList();
                });
                var closeBtn = document.getElementById('snapshot-modal-close');
                if (closeBtn) closeBtn.addEventListener('click', function () { if (modal) modal.style.display = 'none'; });
                modal.addEventListener('click', function (e) {
                    if (e.target === modal) modal.style.display = 'none';
                });
                var createBtn = document.getElementById('snapshot-create-btn');
                if (createBtn) createBtn.addEventListener('click', function () { self.createGraphSnapshot(true); });
                var refreshBtn = document.getElementById('snapshot-refresh-btn');
                if (refreshBtn) refreshBtn.addEventListener('click', function () { self.renderSnapshotList(); });
            }

            /**
             * 创建图谱快照
             * @param {boolean} [isManual] 手动创建（按钮）；缺省为高危动作前的自动快照
             */
            async createGraphSnapshot(isManual) {
                if (typeof kbMetaDB === 'undefined') return;
                try {
                    await kbMetaDB.putSnapshot({
                        auto: !isManual,
                        nodes: JSON.parse(JSON.stringify(this.nodes)),
                        edges: JSON.parse(JSON.stringify(this.edges))
                    });
                    // 只保留最近 20 份
                    var list = await kbMetaDB.getAllSnapshots();
                    for (var i = 20; i < list.length; i++) {
                        await kbMetaDB.deleteSnapshot(list[i].id);
                    }
                    var modal = document.getElementById('snapshot-modal');
                    if (modal && modal.style.display === 'block') {
                        this.renderSnapshotList();
                    }
                } catch (e) {
                    console.error('[快照] 创建失败:', e);
                }
            }

            async renderSnapshotList() {
                var listEl = document.getElementById('snapshot-list');
                if (!listEl) return;
                var self = this;
                var snapshots = (typeof kbMetaDB !== 'undefined') ? await kbMetaDB.getAllSnapshots() : [];
                if (snapshots.length === 0) {
                    listEl.innerHTML = '<div style="font-size:12px;color:var(--text-muted);padding:12px 0;text-align:center;">暂无快照，点击「创建当前快照」开始</div>';
                    return;
                }
                listEl.innerHTML = '';
                snapshots.forEach(function (snap) {
                    var diff = (typeof KBGraphTools !== 'undefined')
                        ? KBGraphTools.diffGraphs(snap.nodes || [], snap.edges || [], self.nodes, self.edges)
                        : null;
                    var timeStr = new Date(snap.savedAt).toLocaleString('zh-CN');
                    var row = document.createElement('div');
                    row.style.cssText = 'border:1px solid var(--border-color);border-radius:6px;padding:8px 10px;margin-bottom:6px;font-size:12px;';
                    var diffText = '';
                    if (diff) {
                        var parts = [];
                        if (diff.addedEdges.length) parts.push('新增关系 ' + diff.addedEdges.length);
                        if (diff.removedEdges.length) parts.push('减少关系 ' + diff.removedEdges.length);
                        if (diff.addedNodes.length) parts.push('新增节点 ' + diff.addedNodes.length);
                        if (diff.removedNodes.length) parts.push('减少节点 ' + diff.removedNodes.length);
                        diffText = parts.length > 0 ? '与当前相比：' + parts.join('、') : '与当前图谱一致';
                    }
                    row.innerHTML = '<div style="display:flex;align-items:center;gap:8px;">' +
                        '<span style="flex:1;"><strong>' + timeStr + '</strong> ' +
                        '<span style="font-size:10px;padding:1px 6px;border-radius:8px;' +
                        (snap.auto ? 'background:rgba(99,102,241,0.15);color:#818cf8;">自动' : 'background:rgba(34,197,94,0.15);color:#22c55e;">手动') +
                        '</span>（' + (snap.nodes || []).length + ' 节点 / ' + (snap.edges || []).length + ' 关系）<br>' +
                        '<span style="color:var(--text-muted);">' + diffText + '</span></span>' +
                        '<button type="button" class="btn btn-sm btn-primary snap-restore-btn">恢复</button>' +
                        '<button type="button" class="btn btn-sm btn-secondary snap-delete-btn" style="color:#ef4444;">删除</button>' +
                        '</div>';
                    row.querySelector('.snap-restore-btn').addEventListener('click', function () {
                        self.restoreGraphSnapshot(snap);
                    });
                    row.querySelector('.snap-delete-btn').addEventListener('click', async function () {
                        if (!confirm('确定删除这条快照吗？')) return;
                        await kbMetaDB.deleteSnapshot(snap.id);
                        self.renderSnapshotList();
                    });
                    listEl.appendChild(row);
                });
            }

            async restoreGraphSnapshot(snap) {
                if (!snap || !Array.isArray(snap.nodes)) return;
                if (!confirm('恢复将覆盖当前的节点位置与全部关系（可通过「撤销」回退）。是否继续？')) return;
                // 高危动作前自动快照（保留恢复前状态）
                await this.createGraphSnapshot(false);
                var beforeState = this._beginEdit();
                // 节点：库内节点恢复位置；自定义节点重新加入
                var currentIds = {};
                this.nodes.forEach(function (n) { currentIds[n.id] = n; });
                (snap.nodes || []).forEach(function (sn) {
                    if (currentIds[sn.id]) {
                        currentIds[sn.id].x = sn.x;
                        currentIds[sn.id].y = sn.y;
                    } else if (sn.isCustom) {
                        this.nodes.push(JSON.parse(JSON.stringify(sn)));
                    }
                }, this);
                // 边：恢复快照中的全部有效关系
                var validIds = {};
                this.nodes.forEach(function (n) { validIds[n.id] = true; });
                this.edges = (snap.edges || []).filter(function (e) {
                    return e && validIds[e.source] && validIds[e.target];
                });
                this._commitEdit('恢复快照', beforeState);
                this.visibleNodeIds.clear();
                this.saveGraph().catch(function () {});
                this.updateNodeList();
                this.updateNodeSelects();
                this.renderGraph();
                if (this.currentCenterNodeId) this.renderNodeRelations(this.currentCenterNodeId);
                var modal = document.getElementById('snapshot-modal');
                if (modal) modal.style.display = 'none';
                this.renderSnapshotList();
            }

            // ===== 时间演化回放（按收录月份回放图谱生长；纯视图，不落盘） =====

            initReplay() {
                var self = this;
                var btn = document.getElementById('replay-btn');
                if (!btn) return;
                btn.addEventListener('click', function () { self.openReplay(); });
                var exitBtn = document.getElementById('replay-exit-btn');
                if (exitBtn) exitBtn.addEventListener('click', function () { self.closeReplay(); });
                var playBtn = document.getElementById('replay-play-btn');
                if (playBtn) playBtn.addEventListener('click', function () { self.toggleReplayPlay(); });
                var slider = document.getElementById('replay-slider');
                if (slider) slider.addEventListener('input', function () {
                    self.stopReplayTimer();
                    self.applyReplayMonth(parseInt(this.value, 10) || 0);
                });
            }

            openReplay() {
                var nodes = this.getFilteredNodes();
                var dated = nodes.filter(function (n) { return n.addDate > 0; }).map(function (n) { return n.addDate; });
                if (dated.length < 2) {
                    alert('当前模式下带收录时间的内容不足，无法回放');
                    return;
                }
                var minTs = Math.min.apply(null, dated);
                var maxTs = Math.max.apply(null, dated);
                var minMonth = new Date(minTs);
                var monthStart = new Date(minMonth.getFullYear(), minMonth.getMonth(), 1).getTime();
                var monthMs = 30 * 24 * 3600 * 1000;
                var monthCount = Math.max(1, Math.ceil((maxTs - monthStart) / monthMs) + 1);
                this._replay = {
                    active: true,
                    originalVisible: new Set(this.visibleNodeIds),
                    monthStart: monthStart,
                    monthMs: monthMs,
                    monthCount: monthCount,
                    timer: null
                };
                var slider = document.getElementById('replay-slider');
                if (slider) { slider.max = String(monthCount - 1); slider.value = String(monthCount - 1); }
                var panel = document.getElementById('replay-panel');
                if (panel) { panel.style.display = 'flex'; }
                this.applyReplayMonth(monthCount - 1);
            }

            _replayMonthEnd(idx) {
                var rp = this._replay;
                return rp.monthStart + (idx + 1) * rp.monthMs;
            }

            applyReplayMonth(idx) {
                var rp = this._replay;
                if (!rp) return;
                idx = Math.max(0, Math.min(rp.monthCount - 1, idx));
                var monthEnd = this._replayMonthEnd(idx);
                var start = new Date(rp.monthStart);
                var end = new Date(monthEnd);
                var nodes = this.getFilteredNodes();
                var visible = new Set();
                var count = 0;
                nodes.forEach(function (n) {
                    // 无收录时间的内容（自定义节点等）始终显示
                    if (!n.addDate || n.addDate <= monthEnd) {
                        visible.add(n.id);
                        count++;
                    }
                });
                this.visibleNodeIds = visible;
                this.renderGraph();
                var label = document.getElementById('replay-label');
                if (label) label.textContent = start.getFullYear() + '年' + (start.getMonth() + 1) + '月 ~ ' + end.getFullYear() + '年' + (end.getMonth() + 1) + '月';
                var countEl = document.getElementById('replay-count');
                if (countEl) countEl.textContent = '已收录显示 ' + count + ' 条内容（共 ' + nodes.length + ' 条）';
            }

            toggleReplayPlay() {
                if (this._replay && this._replay.timer) {
                    this.stopReplayTimer();
                    return;
                }
                var self = this;
                var slider = document.getElementById('replay-slider');
                var cur = slider ? (parseInt(slider.value, 10) || 0) : 0;
                if (slider && cur >= this._replay.monthCount - 1) {
                    cur = 0;
                    slider.value = '0';
                    this.applyReplayMonth(0);
                }
                this._replay.timer = setInterval(function () {
                    if (!slider) { self.stopReplayTimer(); return; }
                    var v = parseInt(slider.value, 10) || 0;
                    if (v >= self._replay.monthCount - 1) {
                        self.stopReplayTimer();
                        return;
                    }
                    slider.value = String(v + 1);
                    self.applyReplayMonth(v + 1);
                }, 900);
                var playBtn = document.getElementById('replay-play-btn');
                if (playBtn) playBtn.textContent = '⏸ 暂停';
            }

            stopReplayTimer() {
                if (this._replay && this._replay.timer) {
                    clearInterval(this._replay.timer);
                    this._replay.timer = null;
                }
                var playBtn = document.getElementById('replay-play-btn');
                if (playBtn) playBtn.textContent = '▶ 播放';
            }

            closeReplay() {
                this.stopReplayTimer();
                if (this._replay) {
                    this.visibleNodeIds = this._replay.originalVisible || new Set();
                    this._replay = null;
                }
                var panel = document.getElementById('replay-panel');
                if (panel) panel.style.display = 'none';
                this.renderGraph();
            }

            // ===== 自动扫描关联（共用算法在 scan-core.js，管理员可见） =====

            initAutoScan() {
                this._scanAddedVisibleIds = [];
                var scanBtn = document.getElementById('auto-scan-btn');
                if (scanBtn && this.isDeveloper) scanBtn.style.display = 'inline-block';
                if (scanBtn) scanBtn.addEventListener('click', () => this.openScanConfig());

                var cfgModal = document.getElementById('scan-config-modal');
                var cfgClose = document.getElementById('scan-config-close');
                var cfgCancel = document.getElementById('scan-config-cancel');
                var scanStart = document.getElementById('scan-start');
                var resModal = document.getElementById('scan-result-modal');
                var resClose = document.getElementById('scan-result-close');

                if (cfgClose) cfgClose.addEventListener('click', () => { if (cfgModal) cfgModal.style.display = 'none'; });
                if (cfgCancel) cfgCancel.addEventListener('click', () => { if (cfgModal) cfgModal.style.display = 'none'; });
                if (scanStart) scanStart.addEventListener('click', () => {
                    if (cfgModal) cfgModal.style.display = 'none';
                    var sameTypeEl = document.getElementById('scan-same-type');
                    var hopsEl = document.getElementById('scan-hops');
                    var scoreEl = document.getElementById('scan-min-score');
                    var topnEl = document.getElementById('scan-topn');
                    var stopEl = document.getElementById('scan-stopwords');
                    var config = {
                        sameTypeOnly: !sameTypeEl || sameTypeEl.value === 'same',
                        maxHops: hopsEl ? parseInt(hopsEl.value, 10) : 1,
                        minScore: scoreEl ? parseFloat(scoreEl.value) : 0,
                        topN: topnEl ? parseInt(topnEl.value, 10) : 50,
                        stopWords: (stopEl && stopEl.value.trim())
                            ? stopEl.value.split(/[,，、\s]+/).filter(w => w)
                            : []
                    };
                    // 先让弹窗关闭再执行同步扫描，避免计算阻塞渲染
                    setTimeout(() => this.runAutoScan(config), 30);
                });
                if (resClose) resClose.addEventListener('click', () => { if (resModal) resModal.style.display = 'none'; });

                var adoptSel = document.getElementById('scan-adopt-selected');
                if (adoptSel) adoptSel.addEventListener('click', () => this.adoptScanCandidates(this._getCheckedScanIds()));
                var adoptAll = document.getElementById('scan-adopt-all');
                if (adoptAll) adoptAll.addEventListener('click', () => this.adoptScanCandidates(null));
                var clearAll = document.getElementById('scan-clear-all');
                if (clearAll) clearAll.addEventListener('click', () => this.discardScanCandidates(null));

                var barView = document.getElementById('scan-candidate-view');
                if (barView) barView.addEventListener('click', () => this.openScanResultModal());
                var barAdopt = document.getElementById('scan-candidate-adopt');
                if (barAdopt) barAdopt.addEventListener('click', () => this.adoptScanCandidates(null));
                var barClear = document.getElementById('scan-candidate-clear');
                if (barClear) barClear.addEventListener('click', () => this.discardScanCandidates(null));
            }

            /**
             * 游客模式自动扫描：遍历所有节点执行星形扫描，自动采纳候选关系
             * 无需用户选择中心节点，直接扫描全部节点对并显示关系
             */
            guestAutoScanAll() {
                if (typeof KBScanCore === 'undefined') return;
                if (!this.nodes || this.nodes.length < 2) {
                    alert('节点不足，无法扫描关系（至少需要2个节点）');
                    return;
                }

                var config = {
                    sameTypeOnly: false,
                    maxHops: 1,
                    minScore: 0,
                    topN: 50,
                    stopWords: []
                };

                var now = Date.now();
                var allCandidates = [];
                var existingPairs = {};
                for (var e = 0; e < this.edges.length; e++) {
                    existingPairs[this.edges[e].source + '|' + this.edges[e].target] = true;
                    existingPairs[this.edges[e].target + '|' + this.edges[e].source] = true;
                }

                // 遍历每个节点作为中心节点进行扫描
                for (var i = 0; i < this.nodes.length; i++) {
                    var centerId = this.nodes[i].id;
                    var result = KBScanCore.scanRelations(this.nodes, this.edges.concat(allCandidates), centerId, config);
                    var candidates = result.candidates || [];
                    for (var j = 0; j < candidates.length; j++) {
                        var c = candidates[j];
                        var pairKey = c.source + '|' + c.target;
                        var pairRev = c.target + '|' + c.source;
                        if (existingPairs[pairKey] || existingPairs[pairRev]) continue;
                        allCandidates.push({
                            id: 'edge_scan_' + now + '_' + allCandidates.length,
                            source: c.source,
                            target: c.target,
                            label: c.label,
                            _candidate: true,
                            _scanMeta: {
                                scannedAt: now,
                                score: c.score,
                                centerNodeId: centerId,
                                commonTags: c.commonTags,
                                commonWords: c.commonWords
                            }
                        });
                        existingPairs[pairKey] = true;
                        existingPairs[pairRev] = true;
                        // 将候选节点显示到画布
                        if (!this.visibleNodeIds.has(c.source)) this.visibleNodeIds.add(c.source);
                        if (!this.visibleNodeIds.has(c.target)) this.visibleNodeIds.add(c.target);
                    }
                }

                if (allCandidates.length === 0) {
                    alert('未发现新的候选关系。');
                    return;
                }

                // 将候选边加入内存
                this.edges = this.edges.concat(allCandidates);
                this._scanAddedVisibleIds = allCandidates.map(function(c) { return c.target; });

                // 为节点安排初始位置（环形布局）
                var centerX = 500, centerY = 400;
                for (var k = 0; k < this.nodes.length; k++) {
                    if (this.visibleNodeIds.has(this.nodes[k].id)) {
                        var angle = (k / this.nodes.length) * Math.PI * 2;
                        var radius = 300 + Math.floor(k / 8) * 160;
                        this.nodes[k].x = centerX + Math.cos(angle) * radius;
                        this.nodes[k].y = centerY + Math.sin(angle) * radius;
                    }
                }

                this.renderGraph();
                this._updateScanCandidateBar();
                this.openScanResultModal();
            }

            openScanConfig() {
                if (!this.currentCenterNodeId) {
                    alert('请先点击左侧节点查看其关系图谱，再进行自动扫描');
                    return;
                }
                var cfgModal = document.getElementById('scan-config-modal');
                if (cfgModal) cfgModal.style.display = 'block';
            }

            /**
             * 通过 Web Worker 执行扫描（大图谱不卡主线程）；Worker 不可用时同步兜底
             */
            _scanViaWorker(nodes, edges, centerId, config) {
                var self = this;
                if (typeof Worker === 'undefined') {
                    return Promise.resolve(KBScanCore.scanRelations(nodes, edges, centerId, config));
                }
                if (self._scanWorker === undefined) {
                    try {
                        self._scanWorker = new Worker('scan-worker.js');
                    } catch (e) {
                        // file:// 等场景 Worker 受限，永久降级为同步
                        self._scanWorker = null;
                        console.warn('[扫描] Worker 创建失败，已降级为同步计算:', e.message);
                    }
                }
                if (!self._scanWorker) {
                    return Promise.resolve(KBScanCore.scanRelations(nodes, edges, centerId, config));
                }
                self._scanReqSeq = (self._scanReqSeq || 0) + 1;
                var requestId = self._scanReqSeq;
                return new Promise(function (resolve) {
                    function handler(ev) {
                        if (!ev.data || ev.data.requestId !== requestId) return;
                        self._scanWorker.removeEventListener('message', handler);
                        if (ev.data.error) {
                            console.warn('[扫描] Worker 计算失败，返回空结果:', ev.data.error);
                            resolve({ candidates: [], scopeFallback: false });
                        } else {
                            resolve(ev.data.result);
                        }
                    }
                    self._scanWorker.addEventListener('message', handler);
                    // 深拷贝，避免结构化克隆与运行时对象相互影响
                    self._scanWorker.postMessage({
                        requestId: requestId,
                        nodes: JSON.parse(JSON.stringify(nodes)),
                        edges: JSON.parse(JSON.stringify(edges)),
                        centerId: centerId,
                        config: config
                    });
                });
            }

            /**
             * 根据候选的标签/共同词猜测关系类型（仅建议，采纳后可在编辑弹窗修改）
             * 时间线/同一UP 等类型无法从文本可靠推断，不做猜测
             */
            _suggestScanType(c) {
                var text = String(c.label || '') + ' ' +
                    (c.commonTags || []).join(' ') + ' ' +
                    (c.commonWords || []).join(' ');
                if (/(续作|续篇|完结|前作|第[一二三四五六七八九十2-9]+期|上篇|中篇|下篇|前篇|后篇|系列)/i.test(text)) return 'series';
                if (/(对比|比较|对比评测|\bVS\b)/i.test(text)) return 'compare';
                if (/(参考|引用|出处|原型|来源|致敬)/i.test(text)) return 'ref';
                return '';
            }

            async runAutoScan(config) {
                var centerId = this.currentCenterNodeId;
                if (!centerId || typeof KBScanCore === 'undefined') return;
                var centerNode = this.nodes.find(n => n.id === centerId);
                if (!centerNode) return;

                var result = await this._scanViaWorker(this.nodes, this.edges, centerId, config);
                var candidates = result.candidates || [];
                var infoEl = document.getElementById('scan-result-info');
                if (infoEl) infoEl.textContent = result.scopeFallback
                    ? '注：当前节点在设定跳数内无其他节点，已按全部节点扫描'
                    : '';

                if (candidates.length === 0) {
                    this._updateScanCandidateBar();
                    alert('未发现「' + (centerNode.title || '当前节点') + '」的新候选关系。' +
                        '\n范围内的 ' + (result.scopeSize || 0) + ' 个内容均已建立关系，或缺少足够的共现信号（禁用词及其碎片、纯数字不参与计分）。' +
                        '\n可尝试：把跳数调到 2、降低相似度阈值，或先给内容补充关键词（批量添加关键词 → 规则式打标签）。' +
                        (result.scopeFallback ? '\n（本次已按全部节点扫描）' : ''));
                    return;
                }

                // 候选边加入内存（不落盘），并把候选对端显示到画布
                var now = Date.now();
                this._scanAddedVisibleIds = [];
                var newlyVisible = [];
                for (var i = 0; i < candidates.length; i++) {
                    var c = candidates[i];
                    this.edges.push({
                        id: 'edge_scan_' + now + '_' + i,
                        source: c.source,
                        target: c.target,
                        label: c.label,
                        type: this._suggestScanType(c),
                        _candidate: true,
                        _scanMeta: {
                            scannedAt: now,
                            score: c.score,
                            centerNodeId: centerId,
                            commonTags: c.commonTags,
                            commonWords: c.commonWords
                        }
                    });
                    if (!this.visibleNodeIds.has(c.target)) {
                        this.visibleNodeIds.add(c.target);
                        this._scanAddedVisibleIds.push(c.target);
                        newlyVisible.push(c.target);
                    }
                }

                // 为本次新显示的候选节点安排环绕当前节点的位置（仅候选期；采纳后可重新点击节点布局）
                for (var k = 0; k < newlyVisible.length; k++) {
                    var nv = this.nodes.find(n => n.id === newlyVisible[k]);
                    if (nv) {
                        var angle = (k / Math.max(1, newlyVisible.length)) * Math.PI * 2;
                        var radius = 650 + Math.floor(k / 8) * 160;
                        nv.x = centerNode.x + Math.cos(angle) * radius;
                        nv.y = centerNode.y + Math.sin(angle) * radius;
                    }
                }

                this.renderGraph();
                this.renderNodeRelations(centerId);
                this._updateScanCandidateBar();
                this.openScanResultModal();
            }

            _getCheckedScanIds() {
                var ids = [];
                var list = document.getElementById('scan-result-list');
                if (!list) return ids;
                list.querySelectorAll('.scan-row-check:checked').forEach(function (check) {
                    var id = check.getAttribute('data-edge-id');
                    if (id) ids.push(id);
                });
                return ids;
            }

            openScanResultModal() {
                var resModal = document.getElementById('scan-result-modal');
                if (!resModal) return;
                this._renderScanResultList();
                resModal.style.display = 'block';
            }

            _refreshScanResultModal() {
                var resModal = document.getElementById('scan-result-modal');
                if (!resModal || resModal.style.display === 'none') return;
                if (this._countScanCandidates() === 0) {
                    resModal.style.display = 'none';
                    return;
                }
                this._renderScanResultList();
            }

            _renderScanResultList() {
                var list = document.getElementById('scan-result-list');
                if (!list) return;
                var self = this;
                list.innerHTML = '';
                var candEdges = this.edges.filter(e => e._candidate)
                    .sort((a, b) => ((b._scanMeta && b._scanMeta.score) || 0) - ((a._scanMeta && a._scanMeta.score) || 0));
                candEdges.forEach(function (edge) {
                    var sNode = self.nodes.find(n => n.id === edge.source);
                    var tNode = self.nodes.find(n => n.id === edge.target);
                    var meta = edge._scanMeta || {};
                    var metaText = (meta.source === 'semantic' ? '语义相似 · 权重 ' : '权重 ') + (meta.score !== undefined ? meta.score : '-');
                    if (edge.type) metaText += ' · 建议类型: ' + (self._edgeTypeName(edge.type) || edge.type);
                    if (meta.commonTags && meta.commonTags.length > 0) {
                        metaText += ' · 共同标签: ' + meta.commonTags.slice(0, 3).join('、');
                    } else if (meta.commonWords && meta.commonWords.length > 0) {
                        metaText += ' · 共同词: ' + meta.commonWords.slice(0, 5).join('、');
                    }

                    var row = document.createElement('div');
                    row.className = 'scan-row';

                    var check = document.createElement('input');
                    check.type = 'checkbox';
                    check.className = 'scan-row-check';
                    check.checked = true;
                    check.setAttribute('data-edge-id', edge.id);

                    var main = document.createElement('div');
                    main.className = 'scan-row-main';
                    var titles = document.createElement('div');
                    titles.className = 'scan-row-titles';
                    titles.textContent = (sNode ? sNode.title : '?') + '  ↔  ' + (tNode ? tNode.title : '?');
                    titles.title = titles.textContent;
                    var metaEl = document.createElement('div');
                    metaEl.className = 'scan-row-meta';
                    metaEl.textContent = metaText;
                    main.appendChild(titles);
                    main.appendChild(metaEl);

                    var discardBtn = document.createElement('button');
                    discardBtn.type = 'button';
                    discardBtn.className = 'btn btn-sm btn-secondary';
                    discardBtn.style.cssText = 'color:#ef4444;padding:2px 8px;font-size:11px;flex-shrink:0;';
                    discardBtn.textContent = '丢弃';
                    discardBtn.addEventListener('click', function () {
                        self.discardScanCandidates([edge.id]);
                        self._refreshScanResultModal();
                    });

                    row.appendChild(check);
                    row.appendChild(main);
                    row.appendChild(discardBtn);
                    list.appendChild(row);
                });
                var countEl = document.getElementById('scan-result-count');
                if (countEl) countEl.textContent = '共 ' + candEdges.length + ' 条候选';
            }

            _countScanCandidates() {
                return this.edges.filter(e => e._candidate).length;
            }

            _updateScanCandidateBar() {
                var bar = document.getElementById('scan-candidate-bar');
                if (!bar) return;
                var count = this._countScanCandidates();
                if (count > 0) {
                    bar.style.display = 'flex';
                    var countEl = document.getElementById('scan-candidate-count');
                    if (countEl) countEl.textContent = count;
                } else {
                    bar.style.display = 'none';
                }
            }

            adoptScanCandidates(edgeIds) {
                if (edgeIds && edgeIds.length === 0) {
                    alert('请先勾选要采纳的候选');
                    return;
                }
                var idSet = edgeIds ? new Set(edgeIds) : null;
                var count = 0;
                var beforeState = this._beginEdit();
                this.edges.forEach(function (e) {
                    if (e._candidate && (!idSet || idSet.has(e.id))) {
                        delete e._candidate;
                        if (e._scanMeta) e._scanMeta.adoptedAt = Date.now();
                        count++;
                    }
                });
                if (count > 0) {
                    this._commitEdit('采纳扫描候选', beforeState);
                    // 采纳后随关系图谱正常保存（relationsGraph + IndexedDB），可在面板中编辑
                    this.saveGraph().catch(function(e) { console.warn('保存图谱失败', e); });
                    this._scanAddedVisibleIds = [];
                    this.renderGraph();
                    if (this.currentCenterNodeId) this.renderNodeRelations(this.currentCenterNodeId);
                    this._updateScanCandidateBar();
                    this._refreshScanResultModal();
                }
            }

            discardScanCandidates(edgeIds) {
                var self = this;
                var idSet = edgeIds ? new Set(edgeIds) : null;
                var before = this.edges.length;
                var beforeState = this._beginEdit();
                this.edges = this.edges.filter(function (e) {
                    return !(e._candidate && (!idSet || idSet.has(e.id)));
                });
                var removed = before - this.edges.length;
                if (removed > 0) {
                    this._commitEdit('丢弃扫描候选', beforeState);
                    // 移除仅因扫描而显示、且现已无任何边的节点（候选不落盘，无需保存）
                    var stillHasEdge = {};
                    this.edges.forEach(function (e) {
                        stillHasEdge[e.source] = true;
                        stillHasEdge[e.target] = true;
                    });
                    this._scanAddedVisibleIds = (this._scanAddedVisibleIds || []).filter(function (id) {
                        if (stillHasEdge[id]) return true;
                        self.visibleNodeIds.delete(id);
                        return false;
                    });
                    this.renderGraph();
                    if (this.currentCenterNodeId) this.renderNodeRelations(this.currentCenterNodeId);
                    this._updateScanCandidateBar();
                    this._refreshScanResultModal();
                }
            }

            /**
             * 渲染当前节点的关系面板
             */
            renderNodeRelations(nodeId) {
                if (!this.nodeRelationsPanel || !this.nodeRelationsList) return;
                if (!nodeId) {
                    this.nodeRelationsPanel.style.display = 'none';
                    return;
                }
                var self = this;
                var relatedEdges = this.edges.filter(function(e) {
                    return e.source === nodeId || e.target === nodeId;
                });

                if (relatedEdges.length === 0) {
                    this.nodeRelationsPanel.style.display = '';
                    this.nodeRelationsList.innerHTML = '<div style="font-size:12px;color:var(--text-muted);padding:8px 0;">该节点暂无关系，点击「从此节点添加」创建</div>';
                } else {
                    this.nodeRelationsPanel.style.display = '';
                    var html = '';
                    relatedEdges.forEach(function(e) {
                        var otherId = e.source === nodeId ? e.target : e.source;
                        var otherNode = self.nodes.find(function(n) { return n.id === otherId; });
                        var otherTitle = otherNode ? (otherNode.title || otherNode.id) : otherId;
                        var relText = e.label || e.note || '';
                        var typeChip = e.type ? '<span style="flex-shrink:0;font-size:10px;padding:1px 5px;border-radius:8px;background:rgba(99,102,241,0.15);color:#818cf8;">' + self.escapeHtml(self._edgeTypeName(e.type) || '其他') + '</span>' : '';
                        html += '<div class="node-relation-item" style="display:flex;align-items:center;gap:6px;padding:4px 0;border-bottom:1px solid var(--border-color);font-size:12px;">' +
                            typeChip +
                            '<span style="flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="' + self.escapeHtml(otherTitle) + '">' + self.escapeHtml(otherTitle) + '</span>' +
                            '<input type="text" class="rel-edit-input" value="' + self.escapeHtml(relText) + '" data-edge-id="' + e.id + '" style="flex:1;min-width:60px;max-width:120px;font-size:11px;padding:2px 4px;border:1px solid var(--border-color);border-radius:3px;background:var(--bg-primary);color:var(--text-primary);">' +
                            '<button type="button" class="btn btn-sm btn-secondary rel-edit-btn" data-edge-id="' + e.id + '" style="padding:1px 6px;font-size:10px;">保存</button>' +
                            '<button type="button" class="btn btn-sm btn-secondary rel-delete-btn" data-edge-id="' + e.id + '" style="padding:1px 6px;font-size:10px;color:var(--danger-color,#ef4444);">删除</button>' +
                            '</div>';
                    });
                    this.nodeRelationsList.innerHTML = html;

                    // 编辑保存
                    this.nodeRelationsList.querySelectorAll('.rel-edit-btn').forEach(function(btn) {
                        btn.addEventListener('click', async function() {
                            var edgeId = btn.dataset.edgeId;
                            var input = self.nodeRelationsList.querySelector('.rel-edit-input[data-edge-id="' + edgeId + '"]');
                            if (!input) return;
                            var newLabel = input.value.trim();
                            var edge = self.edges.find(function(e) { return e.id === edgeId; });
                            if (!edge) return;
                            edge.label = newLabel;
                            edge.note = newLabel;
                            await self.saveGraph();
                            self.renderGraph();
                        });
                    });
                    // 回车保存
                    this.nodeRelationsList.querySelectorAll('.rel-edit-input').forEach(function(input) {
                        input.addEventListener('keydown', function(ev) {
                            if (ev.key === 'Enter') {
                                ev.preventDefault();
                                var edgeId = input.dataset.edgeId;
                                var btn = self.nodeRelationsList.querySelector('.rel-edit-btn[data-edge-id="' + edgeId + '"]');
                                if (btn) btn.click();
                            }
                        });
                    });
                    // 删除
                    this.nodeRelationsList.querySelectorAll('.rel-delete-btn').forEach(function(btn) {
                        btn.addEventListener('click', async function() {
                            var edgeId = btn.dataset.edgeId;
                            var before = self._beginEdit();
                            self.edges = self.edges.filter(function(e) { return e.id !== edgeId; });
                            self._commitEdit('删除关系', before);
                            await self.saveGraph();
                            self.renderGraph();
                            self.renderNodeRelations(nodeId);
                        });
                    });
                }
                this._updateScanCandidateBar();
            }

            /**
             * 将当前以中心节点为视角的关系图谱导出到生长线编辑
             */
            async editInGrowthGraph() {
                if (!this.currentCenterNodeId) {
                    alert('请先点击左侧节点查看其关系图谱');
                    return;
                }
                var centerId = this.currentCenterNodeId;
                // 根据 URL 判断内容类型的辅助函数（与首页 detectContentType 逻辑一致）
                function detectType(node) {
                    if (node.type) return node.type;
                    var url = (node.url || '').toLowerCase();
                    if (url.indexOf('/read/') >= 0 || url.indexOf('/cv') >= 0 ||
                        url.indexOf('medium.com') >= 0 || url.indexOf('zhihu.com') >= 0 ||
                        url.indexOf('/opus/') >= 0) return 'article';
                    if (url.indexOf('/video/') >= 0 || url.indexOf('/watch') >= 0 ||
                        url.indexOf('bilibili.com/video') >= 0 || url.indexOf('youtube.com') >= 0 ||
                        url.indexOf('youtu.be') >= 0) return 'video';
                    return 'video';
                }

                // ===== 导出当前可见子图（visibleNodeIds 内的节点 + 它们之间的边）=====
                var visibleNodes = this.nodes.filter(function(n) {
                    return this.visibleNodeIds.has(n.id);
                }.bind(this));

                // 确保中心节点在可见集合中
                if (visibleNodes.length === 0) {
                    var centerNode = this.nodes.find(function(n) { return n.id === centerId; });
                    if (centerNode) visibleNodes = [centerNode];
                }

                var visibleEdges = this.edges.filter(function(e) {
                    return this.visibleNodeIds.has(e.source) && this.visibleNodeIds.has(e.target);
                }.bind(this));

                // 为每个节点确定最终类型
                var nodeTypeMap = {};
                visibleNodes.forEach(function(n) {
                    nodeTypeMap[n.id] = detectType(n);
                });

                // 保存到 gg_node_graph_<nodeId>（始终覆盖保存，保证所见即所得）
                var data = {
                    centerNodeId: centerId,
                    nodes: visibleNodes.map(function(n) {
                        return {
                            id: n.id,
                            title: n.title,
                            note: n.desc || '',
                            color: '#3b82f6',
                            x: n.x,
                            y: n.y,
                            width: 180,
                            height: 64,
                            parentIds: [],
                            childIds: [],
                            createdAt: Date.now(),
                            _type: nodeTypeMap[n.id] || 'video',
                            _url: n.url || '',
                            _desc: n.desc || '',
                            _tags: n.tags || [],
                            _addDate: n.addDate || Date.now()
                        };
                    }),
                    edges: visibleEdges.map(function(e) {
                        return {
                            id: e.id,
                            source: e.source,
                            target: e.target,
                            note: e.label || e.note || '',
                            color: '#6366f1',
                            createdAt: Date.now()
                        };
                    }),
                    savedAt: Date.now()
                };

                // 始终覆盖保存（不再「已存在则不写」），保证所见即所得
                var key = 'gg_node_graph_' + centerId;
                try {
                    await videoDB.saveGraphData(key, data);
                } catch (e) {
                    console.warn('[editInGrowthGraph] 保存节点图谱到 IndexedDB 失败:', e);
                }

                // 跳转到生长线，带 URL 参数（必须在 IndexedDB 写入完成后跳转）
                window.location.href = 'growth-graph.html?source=node&nodeId=' + encodeURIComponent(centerId);
            }

            zoomIn() {
                this.setZoom(this.zoomLevel * 1.2);
            }

            zoomOut() {
                this.setZoom(this.zoomLevel / 1.2);
            }

            resetZoom() {
                this.setZoom(1);
            }

            setZoom(level) {
                this.zoomLevel = Math.max(0.3, Math.min(3, level));
                this.applyZoom();
            }

            applyZoom() {
                this.graphContent.style.zoom = this.zoomLevel;
                var display = document.getElementById('zoom-level-display');
                if (display) display.textContent = Math.round(this.zoomLevel * 100) + '%';
                this.renderEdges();
                this._scheduleCullRender();   // 缩放后按新视口补渲染（视口剔除）
            }

            addCustomNode() {
                if (!this.isDeveloper) return;

                const sourceType = document.getElementById('node-source-type')?.value || 'existing';

                if (sourceType === 'existing') {
                    const nodeSelect = document.getElementById('node-select');
                    const selectedId = nodeSelect?.value;
                    if (!selectedId) return;

                    const selectedOption = nodeSelect?.options[nodeSelect?.selectedIndex];
                    const title = selectedOption?.dataset.title || '';
                    const type = selectedOption?.dataset.type || 'video';
                    const url = selectedOption?.dataset.url || '';
                    const desc = selectedOption?.dataset.desc || '';
                    const tagsStr = selectedOption?.dataset.tags || '';
                    const tags = tagsStr ? tagsStr.split(',').filter(t => t) : [];

                    const newNode = {
                        id: selectedId,
                        title,
                        type,
                        url,
                        desc,
                        tags,
                        x: 100 + Math.random() * 400,
                        y: 100 + Math.random() * 300
                    };

                    // 检查是否已存在
                    if (!this.nodes.find(n => n.id === newNode.id)) {
                        this.nodes.push(newNode);
                    }
                    this.visibleNodeIds.add(newNode.id);
                    this.updateNodeList();
                    this.updateNodeSelects();
                    this.renderGraph();
                } else {
                    const title = document.getElementById('node-title')?.value?.trim();
                    const type = document.getElementById('node-type')?.value || 'video';
                    const url = document.getElementById('node-url')?.value?.trim() || '';

                    if (!title) return;

                    const newNode = {
                        id: `custom_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
                        title,
                        type,
                        url,
                        desc: '',
                        tags: [],
                        x: 100 + Math.random() * 400,
                        y: 100 + Math.random() * 300,
                        isCustom: true
                    };

                    this.nodes.push(newNode);
                    this.visibleNodeIds.add(newNode.id);
                    this.updateNodeList();
                    this.updateNodeSelects();
                    this.renderGraph();
                }

                this.nodeModal.style.display = 'none';
                this.nodeForm?.reset();
            }

            async removeNode(nodeId) {
                const node = this.nodes.find(n => n.id === nodeId);
                const msg = node?.isCustom
                    ? `确定要删除自定义节点「${node.title}」及其所有关联吗？`
                    : `确定要删除节点「${node.title}」及其所有关联吗？`;
                if (!confirm(msg)) return;

                // 高危动作前自动快照
                await this.createGraphSnapshot(false);
                var before = this._beginEdit();
                this.nodes = this.nodes.filter(n => n.id !== nodeId);
                this.edges = this.edges.filter(e => e.source !== nodeId && e.target !== nodeId);
                this._commitEdit('删除节点', before);
                this.updateNodeList();
                this.updateNodeSelects();
                this.renderGraph();
            }

            // 自动扫描已重构：手动触发 + 候选预览确认，入口在 growth-graph.html（开发者模式「自动扫描关联」）
            addRelation() {
                const sourceId = this.sourceNodeSelect.value;
                const targetId = this.targetNodeSelect.value;
                const label = this.relationLabelInput.value;

                if (!sourceId || !targetId || !label) return;

                var before = this._beginEdit();
                this.edges.push({
                    id: 'edge_' + Date.now(),
                    source: sourceId,
                    target: targetId,
                    label: label
                });
                this._commitEdit('添加关系', before);
                
                // 将涉及的两个节点设为可见
                this.visibleNodeIds.add(sourceId);
                this.visibleNodeIds.add(targetId);
                
                this.relationModal.style.display = 'none';
                this.relationForm.reset();
                this.renderGraph();
                this.renderNodeRelations(sourceId);

                // 自动保存到 IndexedDB，确保手动添加的关系立即持久化
                this._saveEdgesToIndexedDB();
            }

            renderGraph() {
                // 清空容器
                const existingNodes = this.graphContent.querySelectorAll('.node');
                existingNodes.forEach(node => node.remove());
                
                const existingEdges = this.graphContent.querySelectorAll('.edge, .edge-label');
                existingEdges.forEach(edge => edge.remove());
                
                // 获取空状态提示元素
                const emptyHint = document.getElementById('graph-empty-hint');
                
                // 如果没有可见节点，显示提示
                if (this.visibleNodeIds.size === 0) {
                    if (emptyHint) emptyHint.classList.remove('hidden');
                    return;
                }
                if (emptyHint) emptyHint.classList.add('hidden');
                
                // 仅渲染可见节点（同时满足模式过滤）
                var filtered = this.getFilteredNodes().filter(n => this.visibleNodeIds.has(n.id));

                // 视口剔除：节点较多时只渲染视口附近的内容（滚动/缩放后自动补渲染）
                if (filtered.length > 60) {
                    var cullRect = this._visibleWorldRect();
                    if (cullRect) {
                        filtered = filtered.filter(function (n) {
                            return !(n.x + 180 < cullRect.left || n.x > cullRect.right ||
                                     n.y + 90 < cullRect.top || n.y > cullRect.bottom);
                        });
                    }
                }
                filtered.forEach(node => {
                    this.addNodeToGraph(node);
                });
                
                // 渲染可见节点之间的边
                this.renderEdges();
                this.drawMinimap();
            }

            // ===== 小地图（右下角缩略导航，纯视图不落盘） =====

            initMinimap() {
                var wrap = document.getElementById('minimap-wrap');
                var canvas = document.getElementById('minimap-canvas');
                if (!wrap || !canvas) return;
                var self = this;
                canvas.addEventListener('click', function (e) {
                    var world = self._minimapToWorld(e);
                    if (!world || !self.container) return;
                    var zoom = self.zoomLevel || 1;
                    self.container.scrollLeft = Math.max(0, world.x * zoom - self.container.clientWidth / 2);
                    self.container.scrollTop = Math.max(0, world.y * zoom - self.container.clientHeight / 2);
                });
            }

            /** 世界坐标 → 小地图画布缩放比 */
            _minimapScale() {
                var canvas = document.getElementById('minimap-canvas');
                var world = this.graphContent;
                if (!canvas || !world) return 0;
                var w = world.offsetWidth || 3000;
                var h = world.offsetHeight || 2000;
                return Math.min((canvas.width - 6) / w, (canvas.height - 6) / h);
            }

            _minimapToWorld(e) {
                var canvas = document.getElementById('minimap-canvas');
                if (!canvas) return null;
                var rect = canvas.getBoundingClientRect();
                var s = this._minimapScale();
                if (!s) return null;
                return {
                    x: ((e.clientX - rect.left) - 3) / s,
                    y: ((e.clientY - rect.top) - 3) / s
                };
            }

            drawMinimap() {
                var canvas = document.getElementById('minimap-canvas');
                var wrap = document.getElementById('minimap-wrap');
                if (!canvas || !wrap || !this.graphContent) return;
                var visibleCount = this.visibleNodeIds ? this.visibleNodeIds.size : 0;
                if (visibleCount === 0) { wrap.style.display = 'none'; return; }
                wrap.style.display = 'block';
                var ctx = canvas.getContext('2d');
                var s = this._minimapScale();
                if (!s) return;
                ctx.clearRect(0, 0, canvas.width, canvas.height);
                // 世界范围内所有应显示的节点（含被视口剔除的），画为色点
                var nodes = this.getFilteredNodes();
                for (var i = 0; i < nodes.length; i++) {
                    var n = nodes[i];
                    if (!this.visibleNodeIds.has(n.id)) continue;
                    var color = n.type === 'article' ? '#22c55e' : (n.isCustom ? '#8b5cf6' : '#3b82f6');
                    ctx.fillStyle = color;
                    ctx.fillRect(3 + n.x * s - 1, 3 + n.y * s - 1, 2.5, 2.5);
                }
                // 当前视口框
                if (this.container && this.container.clientWidth) {
                    var zoom = this.zoomLevel || 1;
                    var vx = this.container.scrollLeft / zoom;
                    var vy = this.container.scrollTop / zoom;
                    var vw = this.container.clientWidth / zoom;
                    var vh = this.container.clientHeight / zoom;
                    ctx.strokeStyle = '#f59e0b';
                    ctx.lineWidth = 1.2;
                    ctx.strokeRect(3 + vx * s, 3 + vy * s, vw * s, vh * s);
                }
            }

            renderEdges() {
                // 清空现有边
                const existingEdges = this.graphContent.querySelectorAll('.edge, .edge-label');
                existingEdges.forEach(edge => edge.remove());
                
                // 根据模式过滤边
                var filteredEdges = this.getFilteredEdges();

                // 渲染新边（仅渲染两端节点均可见的边）
                filteredEdges.forEach(edge => {
                    if (!this.visibleNodeIds.has(edge.source) || !this.visibleNodeIds.has(edge.target)) return;
                    
                    const sourceNode = this.nodes.find(n => n.id === edge.source);
                    const targetNode = this.nodes.find(n => n.id === edge.target);
                    
                    if (!sourceNode || !targetNode) return;
                    
                    const sourceEl = this.graphContent.querySelector(`.node[data-node-id="${edge.source}"]`);
                    const targetEl = this.graphContent.querySelector(`.node[data-node-id="${edge.target}"]`);
                    
                    if (!sourceEl || !targetEl) return;
                    
                    // 使用逻辑坐标计算边位置（zoom 由 graphContent 的 zoom 属性统一处理）
                    var sourceX = sourceNode.x + sourceEl.offsetWidth / 2;
                    var sourceY = sourceNode.y + sourceEl.offsetHeight / 2;
                    var targetX = targetNode.x + targetEl.offsetWidth / 2;
                    var targetY = targetNode.y + targetEl.offsetHeight / 2;
                    
                    // 创建边（候选扫描边：琥珀色虚线；线粗随权重 2~5px）
                    const edgeEl = document.createElement('div');
                    edgeEl.className = 'edge' + (edge._candidate ? ' edge-candidate' : '');
                    edgeEl.dataset.edgeId = edge.id;

                    const length = Math.sqrt(Math.pow(targetX - sourceX, 2) + Math.pow(targetY - sourceY, 2));
                    const angle = Math.atan2(targetY - sourceY, targetX - sourceX) * 180 / Math.PI;

                    edgeEl.style.width = `${length}px`;
                    edgeEl.style.left = `${sourceX}px`;
                    edgeEl.style.top = `${sourceY}px`;
                    edgeEl.style.transform = `rotate(${angle}deg)`;
                    if (edge._scanMeta && typeof edge._scanMeta.score === 'number') {
                        edgeEl.style.height = Math.min(5, 2 + Math.floor(edge._scanMeta.score / 3)) + 'px';
                    }
                    
                    this.graphContent.appendChild(edgeEl);
                    
                    // 创建边标签（点击可编辑/删除该关系）
                    const labelEl = document.createElement('div');
                    labelEl.className = 'edge-label';
                    labelEl.textContent = edge.label;
                    labelEl.title = '点击编辑/删除此关系';
                    labelEl.addEventListener('click', (e) => {
                        e.stopPropagation();
                        this.openEdgeEdit(edge.id);
                    });
                    
                    var labelX = sourceX + (targetX - sourceX) / 2;
                    var labelY = sourceY + (targetY - sourceY) / 2;
                    
                    labelEl.style.left = `${labelX}px`;
                    labelEl.style.top = `${labelY}px`;
                    labelEl.style.transform = 'translate(-50%, -50%)';
                    
                    this.graphContent.appendChild(labelEl);
                });
            }

            async saveGraph() {
                const graphData = {
                    nodes: this.nodes.map(n => ({
                        id: n.id,
                        title: n.title,
                        type: n.type,
                        url: n.url || '',
                        desc: n.desc || '',
                        tags: n.tags || [],
                        x: n.x,
                        y: n.y,
                        isCustom: n.isCustom || false
                    })),
                    edges: this.edges.filter(e => !e._candidate)
                };
                try {
                    await videoDB.saveGraphData('relationsGraph', graphData);
                } catch (e) {
                    console.warn('[saveGraph] 保存图谱到 IndexedDB 失败:', e);
                }

                // ===== 关键：将手动添加的关系持久化到 IndexedDB =====
                // 这样即使代码更新导致 localStorage 被清理，关系数据也不会丢失
                this._saveEdgesToIndexedDB();
            }

            /**
             * 将边数据保存到 IndexedDB（作为代码更新后的持久化备份）
             */
            async _saveEdgesToIndexedDB() {
                try {
                    if (typeof videoDB !== 'undefined' && videoDB && videoDB.saveRelationsEdges) {
                        await videoDB.saveRelationsEdges(this.edges.filter(e => !e._candidate));
                    }
                } catch (e) {
                    console.warn('保存关系到 IndexedDB 失败:', e);
                }
            }

            /**
             * 从 IndexedDB 加载持久化的关系数据
             */
            async _loadEdgesFromIndexedDB() {
                try {
                    if (typeof videoDB !== 'undefined' && videoDB && videoDB.loadRelationsEdges) {
                        return await videoDB.loadRelationsEdges();
                    }
                } catch (e) {
                    console.warn('从 IndexedDB 加载关系失败:', e);
                }
                return [];
            }

            async loadSavedGraph() {
                var savedGraph = null;
                try { savedGraph = await videoDB.loadGraphData('relationsGraph'); } catch (e) {}
                var legacyMigrated = false;
                if (!savedGraph) {
                    // 一次性迁移：旧版本把图谱存在 localStorage['relationsGraph']。
                    // IndexedDB 无数据时读取旧键（位置/自定义节点/关系），随后落库到 IndexedDB。
                    try {
                        var legacyRaw = localStorage.getItem('relationsGraph');
                        if (legacyRaw) {
                            savedGraph = JSON.parse(legacyRaw);
                            legacyMigrated = true;
                            console.log('[loadSavedGraph] 检测到旧版 localStorage 图谱数据，已迁移读取');
                        }
                    } catch (e) { /* 忽略旧键解析失败 */ }
                }
                if (savedGraph) {
                    try {
                        const graphData = savedGraph;
                        // 合并保存的节点位置和当前数据库节点
                        const savedNodes = graphData.nodes || [];
                        const savedNodeMap = {};
                        savedNodes.forEach(n => { savedNodeMap[n.id] = n; });

                        this.nodes.forEach(node => {
                            const saved = savedNodeMap[node.id];
                            if (saved) {
                                node.x = saved.x;
                                node.y = saved.y;
                            }
                        });

                        // 恢复自定义节点（数据库中没有的）
                        savedNodes.forEach(saved => {
                            if (saved.isCustom && !this.nodes.find(n => n.id === saved.id)) {
                                this.nodes.push({ ...saved });
                            }
                        });

                        this.edges = graphData.edges || [];
                        this.updateNodeList();
                        this.updateNodeSelects();
                        this.renderGraph();
                        // 旧版 localStorage 迁移来的数据落库到 IndexedDB（后续 saveGraph 会持续更新）
                        if (legacyMigrated) {
                            try { await videoDB.saveGraphData('relationsGraph', graphData); } catch (e) {}
                            try { localStorage.removeItem('relationsGraph'); } catch (e) {}
                            console.log('[loadSavedGraph] 旧版图谱数据已写入 IndexedDB，旧 localStorage 键已清理');
                        }
                    } catch (error) {
                        console.error('加载图谱失败:', error);
                    }
                }
            }

            /**
             * 从 IndexedDB 恢复持久化的关系（在 loadSavedGraph 之后调用，作为双保险）
             */
            async restoreEdgesFromIndexedDB() {
                var dbEdges = await this._loadEdgesFromIndexedDB();
                if (!dbEdges || dbEdges.length === 0) return;

                // 获取当前所有有效的节点 ID
                var validNodeIds = new Set(this.nodes.map(function(n) { return n.id; }));

                // 过滤出两端节点都存在的边，避免孤立的无效关系
                var validEdges = dbEdges.filter(function(e) {
                    return validNodeIds.has(e.source) && validNodeIds.has(e.target);
                });

                if (validEdges.length === 0) return;

                // 合并策略：以现有 edges 为基础，补充 IndexedDB 中有但本地没有的边
                var existingPairs = new Set();
                for (var i = 0; i < this.edges.length; i++) {
                    var e = this.edges[i];
                    existingPairs.add(e.source + '|' + e.target);
                    existingPairs.add(e.target + '|' + e.source);
                }

                var addedCount = 0;
                for (var j = 0; j < validEdges.length; j++) {
                    var ve = validEdges[j];
                    var pair = ve.source + '|' + ve.target;
                    var pairRev = ve.target + '|' + ve.source;
                    if (!existingPairs.has(pair) && !existingPairs.has(pairRev)) {
                        this.edges.push({
                            id: ve.id || ('edge_db_' + Date.now() + '_' + j),
                            source: ve.source,
                            target: ve.target,
                            label: ve.label || ve.note || ''
                        });
                        existingPairs.add(pair);
                        addedCount++;
                    }
                }

                if (addedCount > 0) {
                    console.log('[restoreEdgesFromIndexedDB] 从 IndexedDB 恢复了 ' + addedCount + ' 条关系');
                    this.updateNodeList();
                    this.updateNodeSelects();
                    this.renderGraph();
                }
            }
        }

        // 初始化关系图谱
        document.addEventListener('DOMContentLoaded', async () => {
            try {
                const graph = new RelationsGraph();
            } catch (error) {
                console.error('初始化关系图谱失败:', error);
            }
        });
