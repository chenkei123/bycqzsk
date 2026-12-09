/* ============================================================
 * 语义相似分析（实验功能，默认关闭，仅开发者手动触发）
 * 使用 transformers.js 在浏览器本地运行小型多语言句向量模型
 * （Xenova/multilingual-e5-small 量化版，首次需联网下载约 30MB，之后缓存）。
 * 向量缓存在 KBMetaDB 的 vectors store（文本哈希变化时才重新编码）。
 * 失败（无网络/不支持）一律抛错由调用方提示，绝不影响其他功能。
 * ============================================================ */

(function () {
    'use strict';

    var MODEL_ID = 'Xenova/multilingual-e5-small';
    var BATCH_SIZE = 16;

    function hashText(text) {
        var h = 5381;
        var s = String(text || '');
        for (var i = 0; i < s.length; i++) {
            h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
        }
        return h.toString(16);
    }

    var state = { extractor: null, loading: null };

    function ensureModel() {
        if (state.extractor) return Promise.resolve(state.extractor);
        if (!state.loading) {
            state.loading = (async () => {
                var mod = await import('https://cdn.jsdelivr.net/npm/@huggingface/transformers@3/+esm');
                if (mod.env) {
                    mod.env.allowLocalModels = false;
                }
                var extractor = await mod.pipeline('feature-extraction', MODEL_ID, { dtype: 'q8' });
                state.extractor = extractor;
                return extractor;
            })().catch(function (e) {
                state.loading = null;   // 允许下次重试
                throw e;
            });
        }
        return state.loading;
    }

    /** 批量编码，返回 {id: Float32Array} */
    async function buildVectors(items, onProgress) {
        var extractor = await ensureModel();
        var result = {};
        var pending = [];
        var done = 0;
        var total = items.length;

        // 1. 命中缓存的直接取用
        for (var i = 0; i < items.length; i++) {
            var item = items[i];
            var cached = (typeof kbMetaDB !== 'undefined' && kbMetaDB)
                ? await kbMetaDB.vectorGet(item.id) : null;
            if (cached && cached.hash === hashText(item.text) && Array.isArray(cached.vec)) {
                result[item.id] = new Float32Array(cached.vec);
                done++;
                if (onProgress) onProgress(done, total);
            } else {
                pending.push(item);
            }
        }

        // 2. 未命中的分批编码并写缓存
        for (var p = 0; p < pending.length; p += BATCH_SIZE) {
            var batch = pending.slice(p, p + BATCH_SIZE);
            var texts = batch.map(function (it) { return 'passage: ' + it.text; });
            var output = await extractor(texts, { pooling: 'mean', normalize: true });
            var dims = output.dims[output.dims.length - 1];
            for (var b = 0; b < batch.length; b++) {
                var vec = new Float32Array(output.data.slice(b * dims, (b + 1) * dims));
                result[batch[b].id] = vec;
                if (typeof kbMetaDB !== 'undefined' && kbMetaDB) {
                    kbMetaDB.vectorPut({ id: batch[b].id, hash: hashText(batch[b].text), vec: Array.from(vec) });
                }
                done++;
                if (onProgress) onProgress(done, total);
            }
        }
        return result;
    }

    /**
     * 以 centerVec 为基准，在 others（{id, vec} 数组）中找相似对
     * @returns {Array<{id:string, score:number}>} 按 score 降序
     */
    function rankSimilar(centerVec, others, threshold, topN) {
        var scored = [];
        for (var i = 0; i < others.length; i++) {
            var vec = others[i].vec;
            if (!vec) continue;
            var dot = 0;
            var n = Math.min(centerVec.length, vec.length);
            for (var k = 0; k < n; k++) dot += centerVec[k] * vec[k];
            if (dot >= threshold) scored.push({ id: others[i].id, score: dot });
        }
        scored.sort(function (a, b) { return b.score - a.score; });
        return scored.slice(0, topN || 50);
    }

    window.KBSemantic = {
        buildVectors: buildVectors,
        rankSimilar: rankSimilar,
        get modelName() { return MODEL_ID; }
    };
})();
