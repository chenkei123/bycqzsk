/* ============================================================
 * 共用扫描算法核心（KBScanCore）
 * 供关系图谱页（relations.html）与生长线页（growth-graph.html）共同调用。
 * 星形扫描：当前节点 ↔ 范围内其他节点。
 * 信号：关键词(tags)精确共现为主；描述(desc)完整词精确共词为辅
 * （不切词、不做子串匹配，杜绝断章取义）。
 * 纯数字词与禁用词（内置+配置叠加）不参与关联计分。
 * 本文件无任何页面/DOM 依赖。
 * ============================================================ */

(function () {
    'use strict';

    // 人工禁用词：内置固定、始终生效（按完整词比对，标签与描述均适用）
    var SCAN_BUILTIN_STOP_WORDS = ['硬核战双', '考据', '赏析', '潮声回响', '战双', '战双帕弥什', '鸣潮', '硬核战双（文字版）', '文字版'];

    // 兼容两页字段名：生长线节点用 _desc/_tags/_type，关系图谱节点用 desc/tags/type
    function descOf(node) {
        return String(node._desc !== undefined ? node._desc : (node.desc || ''));
    }

    function typeOf(node) {
        return node._type || node.type || '';
    }

    function tagsArrayOf(node) {
        var raw = (node._tags !== undefined) ? node._tags : node.tags;
        if (!raw) return [];
        return Array.isArray(raw) ? raw : String(raw).split(',');
    }

    /**
     * 执行星形扫描：当前节点 ↔ 范围内其他节点
     * @param {Array} nodes 节点列表 [{id, title, desc|_desc, tags|_tags, type|_type}]
     * @param {Array} edges 现有边列表 [{source, target}]（跳数扩展与去重均基于它）
     * @param {string} centerId 当前节点 id
     * @param {Object} config { sameTypeOnly, maxHops, minScore, topN, stopWords }
     * @returns {{candidates: Array, scopeFallback: boolean, cfg: Object}}
     *          candidates: [{source, target, label, score, commonTags, commonWords}]
     */
    function scanRelations(nodes, edges, centerId, config) {
        config = config || {};
        var cfg = {
            sameTypeOnly: config.sameTypeOnly !== false,   // 默认仅同类型
            maxHops: Math.min(3, Math.max(1, parseInt(config.maxHops, 10) || 1)),
            minScore: isFinite(config.minScore) ? parseFloat(config.minScore) : 0,
            topN: Math.min(200, Math.max(1, parseInt(config.topN, 10) || 50)),
            stopWords: Array.isArray(config.stopWords) ? config.stopWords : []
        };
        var emptyResult = { candidates: [], scopeFallback: false, cfg: cfg };
        if (!nodes || nodes.length < 2 || !centerId) return emptyResult;

        var centerNode = null;
        for (var ci = 0; ci < nodes.length; ci++) {
            if (nodes[ci].id === centerId) { centerNode = nodes[ci]; break; }
        }
        if (!centerNode) return emptyResult;

        // ===== 范围：从当前节点沿现有连线 BFS 扩展 maxHops 跳 =====
        var adjacency = {};
        for (var se = 0; se < (edges || []).length; se++) {
            var seEdge = edges[se];
            if (!adjacency[seEdge.source]) adjacency[seEdge.source] = [];
            adjacency[seEdge.source].push(seEdge.target);
            if (!adjacency[seEdge.target]) adjacency[seEdge.target] = [];
            adjacency[seEdge.target].push(seEdge.source);
        }
        var visited = {};
        visited[centerId] = true;
        var frontier = [centerId];
        for (var hop = 0; hop < cfg.maxHops; hop++) {
            var nextFrontier = [];
            for (var fn = 0; fn < frontier.length; fn++) {
                var neighbors = adjacency[frontier[fn]] || [];
                for (var nn = 0; nn < neighbors.length; nn++) {
                    if (!visited[neighbors[nn]]) {
                        visited[neighbors[nn]] = true;
                        nextFrontier.push(neighbors[nn]);
                    }
                }
            }
            frontier = nextFrontier;
        }
        var scopeNodes = [];
        for (var si = 0; si < nodes.length; si++) {
            if (visited[nodes[si].id] && nodes[si].id !== centerId) scopeNodes.push(nodes[si]);
        }
        var scopeFallback = false;
        if (scopeNodes.length === 0) {
            // 当前节点在设定跳数内没有其他节点：退化为全部其他节点（提示由调用方负责）
            for (var sf = 0; sf < nodes.length; sf++) {
                if (nodes[sf].id !== centerId) scopeNodes.push(nodes[sf]);
            }
            scopeFallback = true;
        }
        if (scopeNodes.length === 0) return { candidates: [], scopeFallback: scopeFallback, cfg: cfg };

        // ===== 禁用词（内置 + 配置叠加，均按完整词比对）与纯数字规则 =====
        var stopSet = {};
        for (var bs = 0; bs < SCAN_BUILTIN_STOP_WORDS.length; bs++) {
            stopSet[SCAN_BUILTIN_STOP_WORDS[bs].toLowerCase()] = true;
        }
        for (var cs = 0; cs < cfg.stopWords.length; cs++) {
            var csWord = String(cfg.stopWords[cs]).trim().toLowerCase();
            if (csWord) stopSet[csWord] = true;
        }
        function isBlocked(word) {
            return stopSet[word] || /^[0-9]+$/.test(word);   // 禁用词或纯数字不算关联
        }

        // ===== 信号一（主）：关键词(tags)精确共现 =====
        function getTags(node) {
            var arr = tagsArrayOf(node);
            var out = [];
            for (var gi = 0; gi < arr.length; gi++) {
                var tag = String(arr[gi]).trim().toLowerCase();
                if (tag && out.indexOf(tag) < 0) out.push(tag);
            }
            return out;
        }
        // ===== 信号二（辅）：描述(desc)完整词精确共词，不做子串/切词匹配 =====
        function tokenizeDesc(node) {
            var text = descOf(node).toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ').trim();
            if (!text) return [];
            var parts = text.split(/\s+/);
            var out = [];
            var seen = {};
            for (var pi = 0; pi < parts.length; pi++) {
                var token = parts[pi];
                if (!token || seen[token]) continue;
                seen[token] = true;
                if (token.length < 2) continue;        // 单字词过于泛化，不参与
                if (isBlocked(token)) continue;
                out.push(token);
            }
            return out;
        }

        // 汇总范围内（含当前节点）的标签与描述词，用于共现与 IDF
        var scopeAll = [centerNode].concat(scopeNodes);
        var totalNodes = scopeAll.length;
        var nodeTags = {};
        var nodeWords = {};
        var tagIndex = {};
        var wordIndex = {};
        for (var si2 = 0; si2 < scopeAll.length; si2++) {
            var nd = scopeAll[si2];
            var tagList = getTags(nd).filter(function (t) { return !isBlocked(t); });
            nodeTags[nd.id] = tagList;
            for (var tj = 0; tj < tagList.length; tj++) {
                if (!tagIndex[tagList[tj]]) tagIndex[tagList[tj]] = [];
                tagIndex[tagList[tj]].push(nd.id);
            }
            var wordList = tokenizeDesc(nd);
            nodeWords[nd.id] = wordList;
            for (var wj = 0; wj < wordList.length; wj++) {
                if (!wordIndex[wordList[wj]]) wordIndex[wordList[wj]] = [];
                if (wordIndex[wordList[wj]].indexOf(nd.id) < 0) wordIndex[wordList[wj]].push(nd.id);
            }
        }
        // IDF：仅保留出现于至少 2 个节点（可共现）且不超过 30% 节点（不过于普遍）的词
        var idfMap = {};
        for (var tokenKey in wordIndex) {
            if (!Object.prototype.hasOwnProperty.call(wordIndex, tokenKey)) continue;
            var df = wordIndex[tokenKey].length;
            if (df < 2) continue;
            if (totalNodes > 1 && df / totalNodes > 0.3) continue;
            idfMap[tokenKey] = Math.log(totalNodes / Math.max(df, 1));
        }

        // ===== 已有配对（手动/已采纳/现存候选）不重复扫 =====
        var existingPairs = {};
        for (var ce = 0; ce < (edges || []).length; ce++) {
            existingPairs[edges[ce].source + '|' + edges[ce].target] = true;
            existingPairs[edges[ce].target + '|' + edges[ce].source] = true;
        }

        // ===== 星形计分：当前节点 ↔ 范围内其他节点（共同标签数 *3 + 共词 IDF 之和） =====
        var TAG_WEIGHT = 3;
        var centerTags = nodeTags[centerId] || [];
        var centerWords = nodeWords[centerId] || [];
        var scoreMap = {};   // otherId -> { score, tags, words }
        function bump(otherId) {
            if (!scoreMap[otherId]) scoreMap[otherId] = { score: 0, tags: [], words: [] };
            return scoreMap[otherId];
        }

        for (var mt = 0; mt < centerTags.length; mt++) {
            var tagPostings = tagIndex[centerTags[mt]] || [];
            for (var tp = 0; tp < tagPostings.length; tp++) {
                if (tagPostings[tp] === centerId) continue;
                var tagRec = bump(tagPostings[tp]);
                tagRec.score += TAG_WEIGHT;
                if (tagRec.tags.indexOf(centerTags[mt]) < 0) tagRec.tags.push(centerTags[mt]);
            }
        }
        for (var mw = 0; mw < centerWords.length; mw++) {
            var word = centerWords[mw];
            if (idfMap[word] === undefined) continue;   // 被 DF 过滤的词不参与计分
            var postings = wordIndex[word];
            var idf = idfMap[word];
            for (var pp = 0; pp < postings.length; pp++) {
                if (postings[pp] === centerId) continue;
                var wordRec = bump(postings[pp]);
                wordRec.score += idf;
                if (wordRec.words.indexOf(word) < 0) wordRec.words.push(word);
            }
        }

        var centerType = typeOf(centerNode);
        var nodeMap = {};
        for (var nm = 0; nm < scopeAll.length; nm++) nodeMap[scopeAll[nm].id] = scopeAll[nm];
        var scored = [];
        for (var oid in scoreMap) {
            if (!Object.prototype.hasOwnProperty.call(scoreMap, oid)) continue;
            var otherNode = nodeMap[oid];
            if (!otherNode) continue;
            if (cfg.sameTypeOnly && centerType && typeOf(otherNode) && centerType !== typeOf(otherNode)) continue;
            if (scoreMap[oid].score < cfg.minScore) continue;
            scored.push({ id: oid, score: scoreMap[oid].score, tags: scoreMap[oid].tags, words: scoreMap[oid].words });
        }
        scored.sort(function (a, b) { return b.score - a.score; });

        function formatScore(v) {
            var r = Math.round(v * 10) / 10;
            return (r % 1 === 0) ? String(r) : r.toFixed(1);
        }

        var candidates = [];
        var limit = Math.min(cfg.topN, scored.length);
        for (var i2 = 0; i2 < limit; i2++) {
            var item = scored[i2];
            var pairFwd = centerId + '|' + item.id;
            var pairRev = item.id + '|' + centerId;
            if (existingPairs[pairFwd] || existingPairs[pairRev]) continue;

            var weightText = '权重' + formatScore(item.score);
            var label;
            if (item.tags.length > 0) {
                label = '共同标签: ' + item.tags.slice(0, 3).join('、') + ' · ' + weightText;
            } else if (item.words.length > 0) {
                label = '共同词: ' + item.words.slice(0, 5).join('、') + ' · ' + weightText;
            } else {
                label = '扫描关联 · ' + weightText;
            }

            candidates.push({
                source: centerId,
                target: item.id,
                label: label,
                score: Math.round(item.score * 100) / 100,
                commonTags: item.tags,
                commonWords: item.words
            });
            existingPairs[pairFwd] = true;
            existingPairs[pairRev] = true;
        }

        return { candidates: candidates, scopeFallback: scopeFallback, cfg: cfg };
    }

    window.KBScanCore = {
        scanRelations: scanRelations,
        getBuiltinStopWords: function () { return SCAN_BUILTIN_STOP_WORDS.slice(); }
    };
})();
