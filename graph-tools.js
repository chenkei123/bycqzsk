/* ============================================================
 * 共用图谱算法与互操作工具（KBGraphTools）
 * 供关系图谱页等调用。全部为纯函数，无 DOM / 存储依赖。
 * 包含：最短路径（BFS）、PageRank、度中心性、标签传播社区发现、
 *       静态力导向布局、GraphML/GEXF/DOT/Obsidian Canvas 导出、图谱差异对比。
 * ============================================================ */

(function () {
    'use strict';

    /* ---------- 工具 ---------- */

    function mulberry32(seed) {
        var t = seed >>> 0;
        return function () {
            t += 0x6D2B79F5;
            var r = Math.imul(t ^ (t >>> 15), 1 | t);
            r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
            return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
        };
    }

    function nodeTitle(node) {
        return String((node && (node.title || node.name)) || '未命名');
    }

    /* ---------- 最短路径（无权 BFS） ---------- */

    /**
     * 求两节点间的最短关联路径
     * @returns {{path: string[], edgeIds: string[]}|null} path 为节点 id 序列；不连通返回 null
     */
    function shortestPath(nodes, edges, sourceId, targetId) {
        if (!sourceId || !targetId || sourceId === targetId) return null;
        var adj = {};
        var allEdges = edges || [];
        for (var i = 0; i < allEdges.length; i++) {
            var e = allEdges[i];
            if (!e || !e.source || !e.target) continue;
            if (!adj[e.source]) adj[e.source] = [];
            adj[e.source].push(e.target);
            if (!adj[e.target]) adj[e.target] = [];
            adj[e.target].push(e.source);
        }
        var prev = {};
        prev[sourceId] = null;
        var queue = [sourceId];
        while (queue.length) {
            var cur = queue.shift();
            if (cur === targetId) {
                var path = [];
                var node = targetId;
                while (node !== null) { path.unshift(node); node = prev[node]; }
                var edgeIds = [];
                for (var p = 0; p < path.length - 1; p++) {
                    var a = path[p], b = path[p + 1];
                    for (var j = 0; j < allEdges.length; j++) {
                        var ed = allEdges[j];
                        if ((ed.source === a && ed.target === b) || (ed.source === b && ed.target === a)) {
                            edgeIds.push(ed.id);
                            break;
                        }
                    }
                }
                return { path: path, edgeIds: edgeIds };
            }
            var nbrs = adj[cur] || [];
            for (var k = 0; k < nbrs.length; k++) {
                if (!(nbrs[k] in prev)) {
                    prev[nbrs[k]] = cur;
                    queue.push(nbrs[k]);
                }
            }
        }
        return null;
    }

    /* ---------- PageRank（无向，双向计边） ---------- */

    /**
     * @returns {Array<{id: string, score: number}>} 按 score 降序
     */
    function pageRank(nodes, edges, opts) {
        opts = opts || {};
        var damping = opts.damping || 0.85;
        var iterations = opts.iterations || 30;
        var ids = [];
        var index = {};
        for (var i = 0; i < nodes.length; i++) { index[nodes[i].id] = i; ids.push(nodes[i].id); }
        var n = ids.length;
        if (n === 0) return [];
        var outDeg = new Array(n);
        var inLists = new Array(n);
        for (var z = 0; z < n; z++) { outDeg[z] = 0; inLists[z] = []; }
        function addEdge(s, t) {
            if (s === undefined || t === undefined || s === t) return;
            outDeg[s]++;
            inLists[t].push(s);
        }
        for (var e = 0; e < (edges || []).length; e++) {
            var ed = edges[e];
            if (!ed) continue;
            var s = index[ed.source], t = index[ed.target];
            addEdge(s, t);
            addEdge(t, s);   // 知识图谱按无向处理
        }
        var rank = new Array(n);
        for (var r = 0; r < n; r++) rank[r] = 1 / n;
        for (var it = 0; it < iterations; it++) {
            var next = new Array(n);
            var dangling = 0;
            for (var d = 0; d < n; d++) { next[d] = 0; if (outDeg[d] === 0) dangling += rank[d]; }
            for (var i2 = 0; i2 < n; i2++) {
                var inc = inLists[i2];
                for (var j = 0; j < inc.length; j++) next[i2] += rank[inc[j]] / outDeg[inc[j]];
            }
            for (var i3 = 0; i3 < n; i3++) {
                next[i3] = (1 - damping) / n + damping * (next[i3] + dangling / n);
            }
            rank = next;
        }
        var result = [];
        for (var f = 0; f < n; f++) result.push({ id: ids[f], score: rank[f] });
        result.sort(function (a, b) { return b.score - a.score; });
        return result;
    }

    /* ---------- 度中心性 ---------- */

    /**
     * @returns {Array<{id: string, degree: number}>} 按 degree 降序
     */
    function degreeCentrality(nodes, edges) {
        var deg = {};
        for (var i = 0; i < nodes.length; i++) deg[nodes[i].id] = 0;
        for (var j = 0; j < (edges || []).length; j++) {
            var e = edges[j];
            if (!e) continue;
            if (deg[e.source] !== undefined) deg[e.source]++;
            if (deg[e.target] !== undefined) deg[e.target]++;
        }
        var result = nodes.map(function (n) { return { id: n.id, degree: deg[n.id] || 0 }; });
        result.sort(function (a, b) { return b.degree - a.degree; });
        return result;
    }

    /* ---------- 标签传播社区发现 ---------- */

    /**
     * @returns {Object} nodeId -> 社区编号（数字，0 起）
     */
    function labelPropagation(nodes, edges, opts) {
        opts = opts || {};
        var maxIter = opts.maxIterations || 20;
        var rnd = mulberry32(opts.seed || 42);
        var ids = [];
        var index = {};
        for (var i = 0; i < nodes.length; i++) { index[nodes[i].id] = i; ids.push(nodes[i].id); }
        var labels = ids.map(function (_, i) { return i; });
        var adj = ids.map(function () { return []; });
        for (var e = 0; e < (edges || []).length; e++) {
            var ed = edges[e];
            if (!ed) continue;
            var s = index[ed.source], t = index[ed.target];
            if (s === undefined || t === undefined || s === t) continue;
            adj[s].push(t);
            adj[t].push(s);
        }
        for (var it = 0; it < maxIter; it++) {
            var changed = false;
            var order = ids.map(function (_, i) { return i; });
            for (var sw = order.length - 1; sw > 0; sw--) {
                var sj = Math.floor(rnd() * (sw + 1));
                var stmp = order[sw]; order[sw] = order[sj]; order[sj] = stmp;
            }
            for (var oi = 0; oi < order.length; oi++) {
                var v = order[oi];
                var nbrs = adj[v];
                if (!nbrs.length) continue;
                var counts = {};
                for (var k = 0; k < nbrs.length; k++) {
                    var l = labels[nbrs[k]];
                    counts[l] = (counts[l] || 0) + 1;
                }
                var best = -1, bestC = 0;
                for (var key in counts) {
                    if (!Object.prototype.hasOwnProperty.call(counts, key)) continue;
                    var kk = +key;
                    if (counts[key] > bestC || (counts[key] === bestC && kk < best)) {
                        bestC = counts[key];
                        best = kk;
                    }
                }
                if (bestC > 0 && labels[v] !== best) { labels[v] = best; changed = true; }
            }
            if (!changed) break;
        }
        var map = {};
        for (var m = 0; m < ids.length; m++) map[ids[m]] = labels[m];
        return map;
    }

    /* ---------- 静态力导向布局（迭代 N 轮后返回坐标，无动画） ---------- */

    /**
     * @returns {Object} nodeId -> {x, y}
     */
    function forceLayout(nodes, edges, opts) {
        opts = opts || {};
        var ids = [];
        var index = {};
        for (var i = 0; i < nodes.length; i++) { index[nodes[i].id] = i; ids.push(nodes[i].id); }
        var n = ids.length;
        var result = {};
        if (n === 0) return result;

        var centerX = opts.centerX || 1500;
        var centerY = opts.centerY || 1000;
        var ringR = Math.max(240, Math.min(nodes.length, 80) * 24);
        var px = new Array(n), py = new Array(n);
        for (var p = 0; p < n; p++) {
            var nd = nodes[p];
            if (typeof nd.x === 'number' && typeof nd.y === 'number') {
                px[p] = nd.x; py[p] = nd.y;
            } else {
                var ang = (p / n) * Math.PI * 2;
                px[p] = centerX + Math.cos(ang) * ringR;
                py[p] = centerY + Math.sin(ang) * ringR;
            }
        }
        var springs = [];
        for (var e = 0; e < (edges || []).length; e++) {
            var ed = edges[e];
            if (!ed) continue;
            var s = index[ed.source], t = index[ed.target];
            if (s === undefined || t === undefined || s === t) continue;
            springs.push([s, t]);
        }

        var repulsion = opts.repulsion || 26000;
        var springLen = opts.springLength || 230;
        var springK = opts.springK || 0.03;
        var damping = 0.85;
        // 迭代轮数随规模自适应，控制一次性计算耗时
        var iterations = opts.iterations ||
            Math.max(60, Math.min(300, Math.floor(30000 / Math.max(1, n))));

        for (var it = 0; it < iterations; it++) {
            var fx = new Array(n), fy = new Array(n);
            for (var z = 0; z < n; z++) { fx[z] = 0; fy[z] = 0; }
            // 斥力（O(n²)，限制在有效距离内）
            for (var a = 0; a < n; a++) {
                for (var b = a + 1; b < n; b++) {
                    var dx = px[a] - px[b], dy = py[a] - py[b];
                    var d2 = dx * dx + dy * dy;
                    if (d2 > 400000 || d2 < 1) continue;   // 超过约 630px 不再互斥
                    var d = Math.sqrt(d2);
                    var f = repulsion / d2;
                    var ux = dx / d, uy = dy / d;
                    fx[a] += ux * f; fy[a] += uy * f;
                    fx[b] -= ux * f; fy[b] -= uy * f;
                }
            }
            // 弹簧引力
            for (var sp = 0; sp < springs.length; sp++) {
                var pa = springs[sp][0], pb = springs[sp][1];
                var ddx = px[pb] - px[pa], ddy = py[pb] - py[pa];
                var dd = Math.sqrt(ddx * ddx + ddy * ddy) || 1;
                var f2 = springK * (dd - springLen);
                var ux2 = ddx / dd, uy2 = ddy / dd;
                fx[pa] += ux2 * f2; fy[pa] += uy2 * f2;
                fx[pb] -= ux2 * f2; fy[pb] -= uy2 * f2;
            }
            // 朝向画布中心的弱引力，防止飘散
            for (var c = 0; c < n; c++) {
                fx[c] += (centerX - px[c]) * 0.0015;
                fy[c] += (centerY - py[c]) * 0.0015;
            }
            var maxMove = 0;
            for (var m = 0; m < n; m++) {
                px[m] += Math.max(-60, Math.min(60, fx[m])) * damping;
                py[m] += Math.max(-60, Math.min(60, fy[m])) * damping;
                var mv = Math.abs(fx[m]) + Math.abs(fy[m]);
                if (mv > maxMove) maxMove = mv;
            }
            if (maxMove < 0.05) break;   // 已收敛
        }
        for (var f2b = 0; f2b < n; f2b++) {
            result[ids[f2b]] = { x: Math.round(px[f2b]), y: Math.round(py[f2b]) };
        }
        return result;
    }

    /* ---------- 导出互操作 ---------- */

    function escapeXml(s) {
        return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
            .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }

    function tagsOf(node) {
        var raw = (node && node.tags) || [];
        return Array.isArray(raw) ? raw.join(', ') : String(raw || '');
    }

    function toGraphML(nodes, edges) {
        var out = '<?xml version="1.0" encoding="UTF-8"?>\n' +
            '<graphml xmlns="http://graphml.graphdrawing.org/xmlns">\n' +
            '  <key id="d_title" for="node" attr.name="title" attr.type="string"/>\n' +
            '  <key id="d_type" for="node" attr.name="type" attr.type="string"/>\n' +
            '  <key id="d_desc" for="node" attr.name="desc" attr.type="string"/>\n' +
            '  <key id="d_url" for="node" attr.name="url" attr.type="string"/>\n' +
            '  <key id="e_label" for="edge" attr.name="label" attr.type="string"/>\n' +
            '  <graph id="G" edgedefault="undirected">\n';
        nodes.forEach(function (n) {
            out += '    <node id="' + escapeXml(n.id) + '">\n' +
                '      <data key="d_title">' + escapeXml(nodeTitle(n)) + '</data>\n' +
                '      <data key="d_type">' + escapeXml(n.type || '') + '</data>\n' +
                '      <data key="d_desc">' + escapeXml(n.desc || '') + '</data>\n' +
                '      <data key="d_url">' + escapeXml(n.url || '') + '</data>\n' +
                '    </node>\n';
        });
        (edges || []).forEach(function (e, i) {
            out += '    <edge id="' + escapeXml(e.id || ('e' + i)) + '" source="' + escapeXml(e.source) + '" target="' + escapeXml(e.target) + '">\n' +
                '      <data key="e_label">' + escapeXml(e.label || '') + '</data>\n' +
                '    </edge>\n';
        });
        out += '  </graph>\n</graphml>';
        return out;
    }

    function toGEXF(nodes, edges) {
        var out = '<?xml version="1.0" encoding="UTF-8"?>\n' +
            '<gexf xmlns="http://gexf.net/1.3" version="1.3">\n' +
            '  <graph defaultedgetype="undirected">\n' +
            '    <attributes class="node">\n' +
            '      <attribute id="0" title="title" type="string"/>\n' +
            '      <attribute id="1" title="type" type="string"/>\n' +
            '    </attributes>\n' +
            '    <nodes>\n';
        nodes.forEach(function (n) {
            out += '      <node id="' + escapeXml(n.id) + '" label="' + escapeXml(nodeTitle(n)) + '">\n' +
                '        <attvalues>\n' +
                '          <attvalue for="0" value="' + escapeXml(nodeTitle(n)) + '"/>\n' +
                '          <attvalue for="1" value="' + escapeXml(n.type || '') + '"/>\n' +
                '        </attvalues>\n' +
                '      </node>\n';
        });
        out += '    </nodes>\n    <edges>\n';
        (edges || []).forEach(function (e, i) {
            out += '      <edge id="' + escapeXml(e.id || ('e' + i)) + '" source="' + escapeXml(e.source) + '" target="' + escapeXml(e.target) + '" label="' + escapeXml(e.label || '') + '"/>\n';
        });
        out += '    </edges>\n  </graph>\n</gexf>';
        return out;
    }

    function escapeDot(s) {
        return String(s || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
    }

    function toDOT(nodes, edges) {
        var out = 'digraph KnowledgeGraph {\n  rankdir=LR;\n  node [shape=box, style=rounded];\n';
        nodes.forEach(function (n) {
            out += '  "' + escapeDot(n.id) + '" [label="' + escapeDot(nodeTitle(n)) + '"];\n';
        });
        (edges || []).forEach(function (e, i) {
            out += '  "' + escapeDot(e.source) + '" -> "' + escapeDot(e.target) + '"' +
                (e.label ? ' [label="' + escapeDot(e.label) + '"]' : '') + ';\n';
        });
        out += '}';
        return out;
    }

    function toObsidianCanvas(nodes, edges) {
        var canvasNodes = nodes.map(function (n) {
            var text = nodeTitle(n) +
                (n.type ? '\n\n类型：' + (n.type === 'article' ? '文章' : '视频') : '') +
                (tagsOf(n) ? '\n关键词：' + tagsOf(n) : '') +
                (n.desc ? '\n\n' + n.desc : '') +
                (n.url ? '\n\n' + n.url : '');
            return {
                id: String(n.id),
                type: 'text',
                text: text,
                x: Math.round((n.x || 0) - 200),
                y: Math.round((n.y || 0) - 120),
                width: 400,
                height: 240
            };
        });
        var canvasEdges = (edges || []).map(function (e, i) {
            return {
                id: String(e.id || ('edge' + i)),
                fromNode: String(e.source),
                toNode: String(e.target),
                fromSide: 'right',
                toSide: 'left',
                label: e.label || ''
            };
        });
        return JSON.stringify({ nodes: canvasNodes, edges: canvasEdges }, null, 2);
    }

    /* ---------- 图谱差异对比（快照用） ---------- */

    /**
     * 对比两组图谱数据
     * @returns {{addedEdges, removedEdges, changedEdgeLabels, addedNodes, removedNodes}}
     */
    function diffGraphs(oldNodes, oldEdges, newNodes, newEdges) {
        function pairKey(e) {
            var a = String(e.source || ''), b = String(e.target || '');
            return a < b ? a + '|' + b : b + '|' + a;
        }
        function nodeMapOf(list) {
            var m = {};
            (list || []).forEach(function (n) { m[n.id] = n; });
            return m;
        }
        var oldNodeMap = nodeMapOf(oldNodes);
        var newNodeMap = nodeMapOf(newNodes);
        var oldEdgeMap = {}, newEdgeMap = {};
        (oldEdges || []).forEach(function (e) { oldEdgeMap[pairKey(e)] = e; });
        (newEdges || []).forEach(function (e) { newEdgeMap[pairKey(e)] = e; });

        var addedEdges = [], removedEdges = [], changedEdgeLabels = [];
        Object.keys(newEdgeMap).forEach(function (k) {
            if (!oldEdgeMap[k]) addedEdges.push(newEdgeMap[k]);
            else if ((oldEdgeMap[k].label || '') !== (newEdgeMap[k].label || '')) {
                changedEdgeLabels.push({ key: k, from: oldEdgeMap[k].label || '', to: newEdgeMap[k].label || '' });
            }
        });
        Object.keys(oldEdgeMap).forEach(function (k) {
            if (!newEdgeMap[k]) removedEdges.push(oldEdgeMap[k]);
        });
        var addedNodes = [], removedNodes = [];
        Object.keys(newNodeMap).forEach(function (id) { if (!oldNodeMap[id]) addedNodes.push(newNodeMap[id]); });
        Object.keys(oldNodeMap).forEach(function (id) { if (!newNodeMap[id]) removedNodes.push(oldNodeMap[id]); });

        return {
            addedEdges: addedEdges,
            removedEdges: removedEdges,
            changedEdgeLabels: changedEdgeLabels,
            addedNodes: addedNodes,
            removedNodes: removedNodes
        };
    }

    /* ---------- 导入解析（GraphML / GEXF / Obsidian Canvas） ---------- */

    function decodeXmlEntities(s) {
        return String(s || '')
            .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
            .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
            .replace(/&amp;/g, '&');
    }

    /** 解析 GraphML 文本（容忍属性顺序差异与自闭合节点） */
    function parseGraphML(text) {
        var keyMap = {};
        var keyRe = /<key\b[^>]*\bid="([^"]+)"[^>]*attr\.name="([^"]+)"/g;
        var km;
        while ((km = keyRe.exec(text)) !== null) keyMap[km[1]] = km[2];
        function dataValue(body, attrName) {
            for (var keyId in keyMap) {
                if (!Object.prototype.hasOwnProperty.call(keyMap, keyId) || keyMap[keyId] !== attrName) continue;
                var re = new RegExp('<data[^>]*key="' + keyId + '"[^>]*>([\\s\\S]*?)</data>', 'i');
                var dm = body.match(re);
                if (dm) return decodeXmlEntities(dm[1]);
            }
            return '';
        }
        var nodes = [];
        var nodeRe = /<node\b([^>]*?)(?:\/>|>([\s\S]*?)<\/node>)/g;
        var m;
        while ((m = nodeRe.exec(text)) !== null) {
            var id = (m[1].match(/id="([^"]+)"/) || [])[1];
            if (!id) continue;
            var body = m[2] || '';
            nodes.push({
                id: id,
                title: dataValue(body, 'title') || id,
                type: dataValue(body, 'type') || '',
                desc: dataValue(body, 'desc') || '',
                url: dataValue(body, 'url') || ''
            });
        }
        var edges = [];
        var edgeRe = /<edge\b([^>]*?)(?:\/>|>([\s\S]*?)<\/edge>)/g;
        while ((m = edgeRe.exec(text)) !== null) {
            var attrs = m[1];
            var source = (attrs.match(/source="([^"]+)"/) || [])[1];
            var target = (attrs.match(/target="([^"]+)"/) || [])[1];
            if (!source || !target) continue;
            var label = (attrs.match(/label="([^"]*)"/) || [])[1] || '';
            if (!label && m[2]) label = dataValue(m[2], 'label');
            edges.push({ source: source, target: target, label: decodeXmlEntities(label) });
        }
        return { nodes: nodes, edges: edges };
    }

    /** 解析 GEXF 文本 */
    function parseGEXF(text) {
        var nodes = [];
        var nodeRe = /<node\b([^>]*?)(?:\/>|>([\s\S]*?)<\/node>)/g;
        var m;
        while ((m = nodeRe.exec(text)) !== null) {
            var attrs = m[1];
            var id = (attrs.match(/id="([^"]+)"/) || [])[1];
            if (!id) continue;
            var label = (attrs.match(/label="([^"]*)"/) || [])[1] || id;
            nodes.push({ id: id, title: decodeXmlEntities(label), type: '', desc: '', url: '' });
        }
        var edges = [];
        var edgeRe = /<edge\b([^>]*?)(?:\/>|>[\s\S]*?<\/edge>)/g;
        while ((m = edgeRe.exec(text)) !== null) {
            var attrs2 = m[1];
            var source = (attrs2.match(/source="([^"]+)"/) || [])[1];
            var target = (attrs2.match(/target="([^"]+)"/) || [])[1];
            if (!source || !target) continue;
            var label = (attrs2.match(/label="([^"]*)"/) || [])[1] || '';
            edges.push({ source: source, target: target, label: decodeXmlEntities(label) });
        }
        return { nodes: nodes, edges: edges };
    }

    /** 解析 Obsidian Canvas 文本 */
    function parseObsidianCanvas(text) {
        var data = JSON.parse(text);
        var nodes = (data.nodes || []).map(function (n) {
            var firstLine = String(n.text || '').split('\n')[0].trim();
            return {
                id: String(n.id || ''),
                title: firstLine || String(n.id || ''),
                type: '',
                desc: '',
                url: ''
            };
        }).filter(function (n) { return n.id; });
        var edges = (data.edges || []).map(function (e) {
            return { source: String(e.fromNode || ''), target: String(e.toNode || ''), label: e.label || '' };
        }).filter(function (e) { return e.source && e.target; });
        return { nodes: nodes, edges: edges };
    }

    /** 自动识别格式并解析；失败抛错 */
    function parseGraphFile(text) {
        var t = String(text || '');
        if (t.indexOf('<graphml') >= 0) return parseGraphML(t);
        if (t.indexOf('<gexf') >= 0) return parseGEXF(t);
        if (t.trim().charAt(0) === '{') {
            var parsed = parseObsidianCanvas(t);
            if (parsed.nodes.length > 0 || parsed.edges.length > 0) return parsed;
        }
        throw new Error('无法识别的文件格式');
    }

    window.KBGraphTools = {
        shortestPath: shortestPath,
        pageRank: pageRank,
        degreeCentrality: degreeCentrality,
        labelPropagation: labelPropagation,
        forceLayout: forceLayout,
        toGraphML: toGraphML,
        toGEXF: toGEXF,
        toDOT: toDOT,
        toObsidianCanvas: toObsidianCanvas,
        parseGraphML: parseGraphML,
        parseGEXF: parseGEXF,
        parseObsidianCanvas: parseObsidianCanvas,
        parseGraphFile: parseGraphFile,
        diffGraphs: diffGraphs
    };
})();
