# 代码修改方案：关键词双系统、点赞、分页排序、关系编辑、生长线 Bug 修复

> 工作区：`C:\Users\WQ383\OneDrive\Desktop\文案库\`
> 模式：Plan（仅规划，待你确认后进入实现）

---

## 0. 已确认的设计决策（来自提问）

| 项 | 决策 |
|---|---|
| 点赞主键 | **双主键分离**：链接卡片点赞主键=`(videoId,关键词,模式)`，每个组合仅可点一次；顶部关键词列表点赞主键=`(关键词,模式)` 全局点赞，计数=该关键词在所有链接下的点赞总和。两套计数独立、互不干扰，均带「禁用+防抖」。 |
| 两套关键词可见性 | **管理员可管两套、两套同屏**：标签云同时显示开发者关键词与用户关键词，用颜色/角标区分来源（「管/用」角标）；开关决定「新增关键词落入哪套」以及「当前可编辑哪套」。 |
| 生长线修复范围 | **当前可见子图**：点击「在生长线中编辑」后，生长线显示关系图谱里当前选中节点「正在显示」的子图（`visibleNodeIds` 内的节点 + 它们之间的边），所见即所得。 |
| 自动扫描关系 | **彻底停用**：删除所有已持久化的自动扫描关系（`_isAuto` 边），并停止自动扫描算法——此后生长线/关系图谱只保留手动「添加关系」产生的关系。 |
| 编辑当前节点关系 | **全部**：列出选中节点的所有关系，支持编辑关系文字、删除单条关系、从当前节点快捷添加关系（源节点预填为当前节点）。 |
| 用户关键词存储 | **每条视频加 `userTags` 字段**（与 `tags` 并行），随导入链接一起持久化。 |
| 管理员侧权限 | 「管理员」侧即开发者模式，新增/编辑开发者关键词仍需 `developerMode` 权限；非开发者用户切到管理员侧尝试添加时提示无权限。用户侧始终可添加自己的关键词。 |

---

## 1. 总体架构与数据模型变更

### 1.1 现有结构（已核实）
- DB：IndexedDB `VideoKnowledgeDB` v1，单存储 `videos`，记录字段 `id,type,title,url,cover,desc,tags[],addDate,updateDate`。
- 关键词=每条视频的 `tags[]` 数组（开发者模式写入）。手动关系存 IndexedDB `__kb_relations_edges__`（无 per-edge 标志）。
- 自动扫描关系仅存在于 `growth-graph.js`：`_buildNodeGraphFromDB` 调用 `_scanWithInvertedIndexForGrowth` 生成 `_isAuto:true` 边，并可能随「保存为总图谱/节点图谱」落入 `localStorage` 的 `gg_master_graph` / `gg_node_graph_<id>`。
- 无任何点赞/like 字段或存储。

### 1.2 目标结构
- 视频记录新增并行字段 `userTags[]`（用户关键词），读取时用 `video.userTags || []`，无需迁移旧数据。
- 新增 IndexedDB 存储 `likes`（keyPath `id`），记录 `{ id, count, liked }`：
  - 链接卡片点赞：`id = 'lc|' + videoId + '|' + encodeURIComponent(keyword) + '|' + mode`
  - 顶部列表点赞：`id = 'tl|' + encodeURIComponent(keyword) + '|' + mode`
- 点赞数、用户关键词均存 IndexedDB（版本升级只补存储不丢数据），满足「不随网页版本更新消失」。

### 1.3 受影响文件清单
| 文件 | 改动 |
|---|---|
| `db.js` | 版本 1→2；`onupgradeneeded` 建 `likes` 存储；新增 like 读写方法；`getAllTagsWithStats` 支持按 `tags`/`userTags` 聚合（或新增 `getAllUserTagsWithStats`）。 |
| `core.js` | `getTagStats` 支持 mode 参数（dev/user）。 |
| `index.html` | 知识图谱页加「管理员/用户」开关；标签云上方加「每页50 / 按出现次数 / 按点赞数」控件。 |
| `ui.js` | `renderTagCloud` 改造（双系统+角标+分页+排序+点赞按钮）；`createVideoCard` 关键词区改造（双系统+角标+点赞按钮+用户可加词）；`confirmBatchAddTags` 按 mode 写 `tags`/`userTags`；`switchMode` 重渲染；新增点赞/分页/排序逻辑。 |
| `style.css` | 开关样式（复用 `.toggle-track`）、关键词来源角标、点赞按钮、分页器样式。 |
| `relations.html` | `editInGrowthGraph` 改用 `visibleNodeIds` 子图并覆盖保存；新增「编辑当前节点关系」面板。 |
| `growth-graph.js` | 停用 `_scanWithInvertedIndexForGrowth` 调用；保存时过滤 `_isAuto`；一次性清理历史自动扫描边。 |

---

## 2. 功能一：用户关键词 + 管理员/用户 双系统开关

### 2.1 数据持久化（`db.js`）
- 第 6 行 `this.version = 1;` → `2`。
- `onupgradeneeded`（30–64 行）改为：保留现有 `videos` 创建/补索引逻辑，并在末尾追加：
  ```js
  if (!db.objectStoreNames.contains('likes')) {
      db.createObjectStore('likes', { keyPath: 'id' });
  }
  ```
- 新增方法（参考 `saveRelationsEdges` 写法）：
  - `async putLike(like)` → `transaction(['likes'],'readwrite')` + `store.put(like)`
  - `async getLike(id)` → 返回 `{id,count,liked}` 或 `null`
  - `async getLikes(idArray)` → 批量取（用于一次渲染多卡片）
- `getAllTagsWithStats`（305–320 行）改为 `getAllTagsWithStats(field='tags')`，循环 `video[field]` 而非写死 `video.tags`；或新增 `getAllUserTagsWithStats()` 复用同样逻辑读 `userTags`。推荐前者（一个函数带字段参数）。

### 2.2 开关 UI（`index.html` + `style.css`）
- 在 `.search-section`（36–38 行 `#tag-cloud` 上方）或 `.header .nav`（13–22 行）加入开关，复用现有 `.toggle-track/.toggle-thumb` 结构（样式见 `style.css` 261–310 行）：
  ```html
  <div class="kw-mode-toggle" id="kw-mode-toggle">
    <span class="kw-mode-label label-admin">管理员</span>
    <div class="toggle-track" id="kw-mode-track"><div class="toggle-thumb"></div></div>
    <span class="kw-mode-label label-user">用户</span>
  </div>
  ```
- 状态持久化：`localStorage['kbKeywordMode']`（`'admin' | 'user'`）。默认：开发者 `developerMode==='true'` 时为 `admin`，否则 `user`。非开发者点击「管理员」侧 → 提示无权限并回弹到「用户」。

### 2.3 渲染与写入（`ui.js`）
- 新增 `this.keywordMode = localStorage['kbKeywordMode'] || (this.isDeveloper ? 'admin' : 'user')`。
- `renderTagCloud`（1651–1715）：
  - 根据 `this.keywordMode` 取 `getAllTagsWithStats(this.keywordMode==='admin'?'tags':'userTags')`。
  - 每个 `<span class="tag">` 加来源角标（`tag-admin` / `tag-user` class + 「管/用」小标）。
  - 每个 tag 右侧加点赞按钮（见功能二）。
  - 点击 tag 筛选时，把当前 mode 一并记入 `coreService.currentTagFilter`（保证筛选的是对应系统的关键词）。
- `confirmBatchAddTags`（1576–1625）：第 1611/1619 行依据 `this.keywordMode` 选择写入字段：
  - `admin` 且 `isDeveloper` → 读写 `video.tags`
  - `user`（或 `admin` 但非开发者）→ 读写 `video.userTags`（非开发者强制走 userTags）
- `switchMode`（676–690）：知识图谱模式重渲染标签云时带入当前 mode。

### 2.4 链接卡片关键词区（`ui.js` `createVideoCard` 1092–1130）
- `tagsHtml` 改为同时渲染 `content.tags`（来源=admin）与 `content.userTags`（来源=user）两类 chip，各自带 `data-mode` 与来源 class。
- 每个 chip 右侧加点赞按钮（功能二）。
- 来源=admin 的 chip：仅当 `keywordMode==='admin' 且 isDeveloper` 时可删除/编辑；来源=user 的 chip：始终可删除（用户可管理自己的词）。
- 用户模式下，卡片提供一个轻量「+关键词」输入（回车即把词写入该视频 `userTags`），开发者模式下写入 `tags`（需权限）。

---

## 3. 功能二：点赞功能（双主键 + 禁用 + 防抖 + 1w 格式化）

### 3.1 通用逻辑（`ui.js`）
- 新增 `formatLikeCount(n)`：`n < 10000` → 原数字；`n >= 10000` → `(n/10000)` 最多 1 位小数、去尾随 `.0` 后加 `'w'`（如 `10000→'1w'`、`23500→'2.3w'`）。
- 新增 `async handleLike(btn, likeId, countEl)`：
  1. 若 `btn.disabled` 或 `btn.dataset.lock==='1'` → 直接 return（防抖/已点）。
  2. 立即 `btn.disabled=true; btn.dataset.lock='1'`（禁用+防抖锁）。
  3. `const rec = await videoDB.getLike(likeId) || {id:likeId,count:0,liked:false}`；若 `rec.liked` → 保持禁用 return。
  4. `rec.count += 1; rec.liked = true; await videoDB.putLike(rec)`。
  5. `countEl.textContent = formatLikeCount(rec.count)`。
  6. 失败则 `btn.disabled=false; btn.dataset.lock='0'` 并提示。

### 3.2 链接卡片点赞
- 在 `tagsHtml` 每个 chip 后拼点赞按钮：`<button class="tag-like" data-like-id="lc|VID|KW|MODE">👍 <span class="like-count">N</span></button>`。
- 渲染时用 `videoDB.getLikes([...])` 批量取已有点赞，初始化 `disabled/liked` 与计数；绑定 `handleLike`（防抖+禁用天然满足「同一链接+同一关键词只能点一次」）。

### 3.3 顶部标签云点赞
- 每个 `<span class="tag">` 内追加点赞按钮，`likeId = 'tl|' + encodeURIComponent(tag) + '|' + mode`。
- 计数=该关键词全局点赞（与卡片点赞独立，符合双主键决策）。

---

## 4. 功能三：知识图谱关键词列表分页 + 排序

### 4.1 控件（`index.html`）
- 在 `#tag-cloud` 上方加工具条：
  ```html
  <div class="tag-toolbar">
    <span>共 <b id="tag-total">0</b> 个关键词</span>
    <label>排序
      <select id="tag-sort">
        <option value="count">按出现次数</option>
        <option value="likes">按点赞数</option>
      </select>
    </label>
    <span id="tag-page-info"></span>
    <button id="tag-prev">上一页</button>
    <button id="tag-next">下一页</button>
  </div>
  ```

### 4.2 逻辑（`ui.js` `renderTagCloud` 改造）
- 新增状态：`this.tagPageSize=50; this.tagPage=0; this.tagSort='count'`。
- 聚合后先按 `tagSort` 排序：`count` → 用 `stats.count`；`likes` → 用该关键词全局点赞数（批量 `videoDB.getLikes` 取 `tl|...|mode`）。
- 分页：`totalPages = ceil(list.length/50)`；截取当前页渲染；更新 `#tag-page-info` 与翻页按钮 disabled 态。
- 翻页/排序变更 → 仅重渲染标签云（保留卡片视图不变）。

---

## 5. 功能四：关系图谱「编辑当前节点关系」（`relations.html`）

### 5.1 DOM
- 在节点列表区或新增侧栏面板，加「当前节点关系」面板 `#node-relations-panel`（默认隐藏，选中节点后显示）。

### 5.2 逻辑
- `showNodeWithRelations`（1189–1207）末尾调用 `this.renderNodeRelations(currentCenterNodeId)`。
- 新增 `renderNodeRelations(nodeId)`：
  - 取 `this.edges.filter(e => e.source===nodeId || e.target===nodeId)`。
  - 每条关系渲染一行：对方节点标题 + 关系文字（`e.label || e.note`）+ 操作：
    - 「编辑」：行内 input 改文字 → 回车写回 `e.label`/`e.note` → `saveGraph()` + `renderGraph()`。
    - 「删除」：从 `this.edges` 移除该边 → `saveGraph()`（同时 `_saveEdgesToIndexedDB()` 写 IndexedDB `__kb_relations_edges__`）+ `renderGraph()`。
    - 「从此节点添加」：打开现有 `#relation-modal`，把 `sourceNodeSelect.value` 预填为 `nodeId`（复用 `addRelation` 1830–1854，新增边带 `_isManual`，保存时落到 IndexedDB）。
- 保存路径与现有 `saveGraph()`（1942 行）/ `_saveEdgesToIndexedDB()` 一致 → 生长线读取 `__kb_relations_edges__` 时同步生效。

---

## 6. 功能五：修复「在生长线中编辑」显示成总图谱（Bug）

根因（`relations.html` `editInGrowthGraph` 1614–1720）：用全量 `this.edges` 做 3 跳 BFS（范围过大），且「已存在则不覆盖」会复用历史偏大子图。

### 6.1 修改 `editInGrowthGraph`（1614–1720）
替换为导出**当前可见子图**：
```js
var centerId = this.currentCenterNodeId;
var visibleNodes = this.nodes.filter(n => this.visibleNodeIds.has(n.id));
var visibleEdges = this.edges.filter(e =>
    this.visibleNodeIds.has(e.source) && this.visibleNodeIds.has(e.target));
// 用 visibleNodes / visibleEdges 构造 data（节点/边映射与原逻辑相同）
var data = { centerNodeId:centerId, nodes: visibleNodes.map(...), edges: visibleEdges.map(...) , savedAt: Date.now() };
// 关键：始终覆盖保存（不再「已存在则不写」），保证所见即所得
localStorage.setItem('gg_node_graph_' + centerId, JSON.stringify(data));
window.location.href = 'growth-graph.html?source=node&nodeId=' + encodeURIComponent(centerId);
```
- 若 `visibleNodeIds` 仅含 centerId（无邻居），仍至少保存中心节点，避免空图。

### 6.2 生长线加载侧（无需改，已正确）
- `growth-graph.js` `_loadNodeGraphData`（2751–2847）读取 `gg_node_graph_<id>` 并渲染；由于 6.1 始终覆盖保存，加载到的就是该节点可见子图，Bug 消除。
- 合并 IndexedDB 手动关系（2785–2825）对可见子图是幂等补充（existingPairs 去重），不影响结果。

---

## 7. 功能六：删除历史自动扫描关系 + 停用自动扫描

### 7.1 停用自动扫描（`growth-graph.js`）
- `_buildNodeGraphFromDB`（2853–2973）：删除 2934–2947 行的自动扫描块（调用 `_scanWithInvertedIndexForGrowth` 并 push `_isAuto` 边），仅保留手动关系（已有 2906–2932 块）。
- `_saveAsMasterGraph`（2549）/ `_saveAsNodeGraph`（2573）：保存前过滤 `edges = edges.filter(e => !e._isAuto)`，防御性保证落盘无自动边。
- `_scanWithInvertedIndexForGrowth`（2979 起）可保留函数体不调用，或整体删除（推荐保留函数、仅删调用，降低风险）。

### 7.2 一次性清理历史自动边（迁移）
- 新增 `cleanupAutoScanEdges()`：遍历 `localStorage` 键，匹配 `gg_master_graph` 与 `gg_node_graph_` 前缀，解析后 `data.edges = data.edges.filter(e => e._isAuto !== true)`，回写；用 `localStorage['kb_autoscan_cleaned_v1']` 做一次性守卫。
- 在 `growth-graph.js` `App._init`（2662 行）开头调用一次（仅首次）。
- IndexedDB `__kb_relations_edges__` 与 `relations.html` `relationsGraph` 本就只含手动关系，无需处理。

---

## 8. 实施顺序建议（降低回归风险）
1. `db.js`：版本升级 + `likes` 存储 + like 方法 + 标签聚合按字段。（基础，先落地）
2. `index.html` + `style.css`：开关 + 分页/排序控件 + 样式。
3. `ui.js`：双系统标签云（角标/分页/排序/点赞）+ 卡片双系统关键词与点赞 + 批量加词按 mode。
4. `relations.html`：编辑当前节点关系面板。
5. `relations.html`：`editInGrowthGraph` 改可见子图。
6. `growth-graph.js`：停用自动扫描 + 保存过滤 + 一次性清理。
7. 回归验证（见下）。

---

## 9. 验证清单（实现后手动核对）
- [ ] 开关切「管理员」显示开发者关键词并可编辑（开发者权限下）；切「用户」显示用户关键词，开发者关键词只读、不可编辑。
- [ ] 用户在「用户」模式下给某链接加词 → 该词出现在该卡片（来源=用户）与标签云（用户色），刷新/重开页面后仍在（IndexedDB 持久化）。
- [ ] 链接卡片点赞：同一 `(链接,关键词,模式)` 只能点一次（点后禁用）；顶部列表点赞独立计数；达 10000 显示 `1w`。
- [ ] 快速连点点赞按钮：防抖+禁用生效，计数不重复增加。
- [ ] 标签云分页每页 50，翻页/排序（出现次数、点赞数）正常。
- [ ] 关系图谱选中节点 → 面板列出其全部关系，可编辑文字/删除单条/从此节点添加；保存后生长线能读到。
- [ ] 「在生长线中编辑」→ 生长线画布显示的是该节点在关系图谱中「正在显示」的子图，而非总图谱。
- [ ] 历史自动扫描关系已被清除（`gg_master_graph`/`gg_node_graph_*` 无 `_isAuto`）；后续打开生长线不再自动补充扫描关系；手动「添加关系」保留。
- [ ] 既有功能无回归：标签筛选、搜索、时间线/知识图谱切换、批量导入、导出、分类拖拽、关系图谱手动关系、生长线手动编辑保存。

---

## 10. 风险与备注
- **DB 版本升级**：`videos` 存储数据在 `onupgradeneeded` 中保持不变（仅补索引 + 建 `likes`），旧用户数据不丢。
- **双系统同屏排序**：合并列表按各自出现次数/点赞数排序；同一文本在两套中视为两个独立关键词（符合「互不干扰」）。
- **本地单用户**：点赞数实际为 0/1（点后禁用），`1w` 格式化为防御性实现，兼容未来多用户/预置数据。
- **自动扫描停用影响**：生长线「local/master」模式仅显示手动关系，图谱会变稀疏——这是你的明确选择。
